# =====================================================================
# MKD-WiFi POS gate - inventory sync + atomic policy swap + local expiry
# ---------------------------------------------------------------------
# DO NOT INSTALL / ENABLE UNTIL:
#   1. mkd-pos-inventory has been verified live and the saved POS rows
#      match the devices actually present on the POS VLAN, AND
#   2. the treatment of existing POS devices has been approved.
#
# What one run does:
#   - reads currently active POS VLAN ARP entries + DHCP hostnames
#   - POSTs C|MAC|IP|HOSTNAME inventory to /mkd/api/pos/sync?format=text
#   - validates OK|serverEpoch|received|policyCount response
#   - rebuilds the inactive allow chain from M|MAC|expiresEpoch|name lines
#   - keeps only entries whose expiresEpoch > now (NTP-synchronised clock)
#   - swaps the forward jump to the rebuilt chain, then clears the old
#     chain
#   - if the cloud request fails, keeps the active policy and prunes any
#     locally expired allow rule using NTP time (fail-safe to paid expiry)
#
# Enforcement layout (RouterOS 7.23.4):
#   forward: in-interface=vlan-pos -> jump mkd-pos-gate (before the
#            "established fwd" rule so Stop cuts existing connections too)
#   mkd-pos-gate-a / mkd-pos-gate-b:
#       drop traffic to private/ZT/link-local ranges (same isolation as
#       the existing POS isolate rules), accept allowed client MACs,
#       then drop everything else.
#   The jump rule is inserted before the "established fwd" forward rule.
#   If an operator disables the MKD-POS-GATE jump rule, this script exits
#   without changing policy or fetching (emergency bypass).
#
# NTP: the router NTP client must be enabled and synchronized. The script
# converts the local Africa/Lagos clock to UTC epoch using gmt-offset and
# dst-active. If NTP is not yet synchronized, a successful poll falls
# back to serverEpoch; a failed poll then leaves the current policy as-is.
#
# INSTALL (after approval):
#   1. Replace apiKey with the MKD-WiFi network API key.
#   2. Disable the safe inventory scheduler so only one poll runs:
#        /system scheduler disable [find name="mkd-pos-inventory"]
#   3. Create script "mkd-pos-gate" from this file (policy below), run once:
#        /system script add name=mkd-pos-gate \
#          source=[/file get mkd-pos-gate.rsc contents] \
#          policy=ftp,reboot,read,write,policy,test,password,sniff,sensitive,romon
#        /file remove mkd-pos-gate.rsc
#        /system script run mkd-pos-gate
#   4. Scheduler every 30s:
#        /system scheduler add name=mkd-pos-gate interval=30s \
#          start-time=startup on-event="/system script run mkd-pos-gate" \
#          policy=ftp,read,write,policy,test,sensitive
#
# ROLLBACK / BYPASS:
#   - Immediate bypass without losing rules:
#       /ip firewall filter disable [find where comment="MKD-POS-GATE"]
#   - Full removal:
#       /system scheduler disable [find name="mkd-pos-gate"]
#       /ip firewall filter remove [find where comment="MKD-POS-GATE" or chain="mkd-pos-gate-a" or chain="mkd-pos-gate-b"]
#       /system script remove [find name="mkd-pos-gate"]
# =====================================================================

:local apiKey "REPLACE_WITH_MKD_NETWORK_API_KEY"
:local apiUrl "https://zmolotveyvkplfrgrqqw.supabase.co/functions/v1/mkd/api/pos/sync?format=text"
:local posInterface "vlan-pos"
:local dhcpServer "pos-dhcp"
:local jumpComment "MKD-POS-GATE"
:local allowPrefix "MKD-POS-ALLOW"
:local chainA "mkd-pos-gate-a"
:local chainB "mkd-pos-gate-b"
:local tmpFile "mkd-pos-sync.txt"

# ---------- 0) respect an operator-disabled jump as an emergency bypass ----------
:local jump [/ip firewall filter find where comment=$jumpComment]
:if ([:len $jump] > 0) do={
    :if ([/ip firewall filter get $jump disabled] = true) do={ :return "" }
}

# ---------- 1) local UTC epoch from NTP-synchronised clock ----------
:local ntpSynced false
:do {
    :if ([/system ntp client get status] = "synchronized") do={ :set ntpSynced true }
} on-error={}

:local nowEpoch 0
:if ($ntpSynced) do={
    :local d [/system clock get date]
    :local t [/system clock get time]
    :local y [:tonum [:pick $d 0 4]]
    :local m [:tonum [:pick $d 5 7]]
    :local day [:tonum [:pick $d 8 10]]
    :local hh [:tonum [:pick $t 0 2]]
    :local mm [:tonum [:pick $t 3 5]]
    :local ss [:tonum [:pick $t 6 8]]
    :local a ((14 - $m) / 12)
    :local yy ($y + 4800 - $a)
    :local mo ($m + 12 * $a - 3)
    :local jdn ($day + ((153 * $mo + 2) / 5) + 365 * $yy + ($yy / 4) - ($yy / 100) + ($yy / 400) - 32045)
    :local pseudo (($jdn - 2440588) * 86400 + $hh * 3600 + $mm * 60 + $ss)
    :local off [/system clock get gmt-offset]
    :local dst false
    :do { :set dst [/system clock get dst-active] } on-error={}
    :if ($dst = true) do={ :set off ($off + 3600) }
    :set nowEpoch ($pseudo - $off)
}

# ---------- 2) collect active POS VLAN devices ----------
:local lines ""
:local seen 0
:foreach a in=[/ip arp find where interface=$posInterface] do={
    :local st [/ip arp get $a status]
    :if ($st = "reachable" or $st = "delay" or $st = "probe") do={
        :local ip [/ip arp get $a address]
        :if ([:len $ip] >= 12 and [:pick $ip 0 11] = "192.168.20." and $ip != "192.168.20.1") do={
            :local mac [/ip arp get $a mac-address]
            :if ([:len $mac] = 17) do={
                :local host ""
                :foreach l in=[/ip dhcp-server lease find where server=$dhcpServer mac-address=$mac] do={
                    :do {
                        :local h [/ip dhcp-server lease get $l host-name]
                        :if ([:len $h] > 0) do={ :set host $h }
                    } on-error={}
                }
                :if ([:typeof [:find $host "|"]] != "nil") do={ :set host "" }
                :if ([:typeof [:find $host "\n"]] != "nil") do={ :set host "" }
                :if ([:typeof [:find $host "\r"]] != "nil") do={ :set host "" }
                :if ([:len $host] > 60) do={ :set host [:pick $host 0 60] }
                :set lines ($lines . "C|" . $mac . "|" . $ip . "|" . $host . "\n")
                :set seen ($seen + 1)
            }
        }
    }
}
:if ([:len $lines] = 0) do={ :set lines "EMPTY\n" }

# ---------- 3) sync inventory + fetch full policy ----------
:local f [/file find name=$tmpFile]
:if ([:len $f] > 0) do={ /file remove $f }
:local resp ""
:do {
    /tool fetch url=$apiUrl mode=https check-certificate=yes http-method=post \
        http-header-field=("Content-Type:text/plain,x-api-key:" . $apiKey . ",Accept:text/plain") \
        http-data=$lines dst-path=$tmpFile
    :set f [/file find name=$tmpFile]
    :if ([:len $f] > 0) do={
        :set resp [/file get $f contents]
        /file remove $f
    }
} on-error={
    :local f2 [/file find name=$tmpFile]
    :if ([:len $f2] > 0) do={ /file remove $f2 }
}

# ---------- 4) validate OK|serverEpoch|... header ----------
:local respOk false
:local serverEpoch 0
:if ([:len $resp] > 3 and [:pick $resp 0 3] = "OK|") do={
    :local nl [:find $resp "\n"]
    :local head $resp
    :if ([:typeof $nl] != "nil") do={ :set head [:pick $resp 0 $nl] }
    :local p1 [:find $head "|"]
    :local rest [:pick $head ($p1 + 1) [:len $head]]
    :local p2 [:find $rest "|"]
    :if ([:typeof $p2] != "nil") do={
        :local epStr [:pick $rest 0 $p2]
        :if ([:len $epStr] > 0 and [:tostr [:tonum $epStr]] = $epStr) do={
            :set serverEpoch [:tonum $epStr]
            :set respOk true
        }
    }
}

# ---------- 5) sync failed: keep active policy, prune locally expired rules ----------
:if ($respOk = false) do={
    :if ($ntpSynced) do={
        :set jump [/ip firewall filter find where comment=$jumpComment]
        :if ([:len $jump] > 0) do={
            :local active [/ip firewall filter get $jump jump-target]
            :local pruned 0
            :foreach r in=[/ip firewall filter find where chain=$active] do={
                :local c ""
                :do { :set c [/ip firewall filter get $r comment] } on-error={}
                :if ([:len $c] > 14 and [:pick $c 0 14] = ($allowPrefix . "|")) do={
                    :local first [:find $c "|"]
                    :local rest [:pick $c ($first + 1) [:len $c]]
                    :local second [:find $rest "|"]
                    :if ([:typeof $second] != "nil") do={
                        :local expStr [:pick $rest ($second + 1) [:len $rest]]
                        :if ([:len $expStr] > 0 and [:tostr [:tonum $expStr]] = $expStr) do={
                            :if ([:tonum $expStr] <= $nowEpoch) do={
                                :do {
                                    /ip firewall filter remove $r
                                    :set pruned ($pruned + 1)
                                } on-error={}
                            }
                        }
                    }
                }
            }
            :if ($pruned > 0) do={
                :log warning ("MKD-POS-GATE: cloud sync failed - locally expired " . $pruned . " client(s)")
            }
        }
    } else={
        :log warning "MKD-POS-GATE: sync failed and NTP not synchronized - keeping current policy"
    }
    :return ""
}

# Prefer the NTP-synchronised local clock; fall back to serverEpoch if NTP is not ready.
:if ($ntpSynced = false) do={
    :log warning "MKD-POS-GATE: NTP not synchronized - using server epoch for this poll"
    :set nowEpoch $serverEpoch
}

# ---------- 6) choose the inactive chain and build the new policy there ----------
:set jump [/ip firewall filter find where comment=$jumpComment]
:local oldTarget ""
:local target $chainA
:if ([:len $jump] > 0) do={
    :local cur [/ip firewall filter get $jump jump-target]
    :if ($cur = $chainA) do={ :set target $chainB; :set oldTarget $chainA }
    :if ($cur = $chainB) do={ :set target $chainA; :set oldTarget $chainB }
    :if (([:len $oldTarget] = 0) and ($cur != $chainA) and ($cur != $chainB)) do={
        :set target $chainA
        :set oldTarget $chainB
    }
} else={
    :set oldTarget $chainB
}

:local stale [/ip firewall filter find where chain=$target]
:if ([:len $stale] > 0) do={ /ip firewall filter remove $stale }

# Preserve POS isolation even though the gate jump runs before the old isolation rules.
/ip firewall filter add chain=$target action=drop dst-address="192.168.33.0/24" comment="MKD-POS-GATE-ISOLATE|main-lan"
/ip firewall filter add chain=$target action=drop dst-address="10.0.0.0/8" comment="MKD-POS-GATE-ISOLATE|10-8"
/ip firewall filter add chain=$target action=drop dst-address="172.16.0.0/12" comment="MKD-POS-GATE-ISOLATE|172-16"
/ip firewall filter add chain=$target action=drop dst-address="192.168.0.0/16" comment="MKD-POS-GATE-ISOLATE|192-168"
/ip firewall filter add chain=$target action=drop dst-address="100.64.0.0/10" comment="MKD-POS-GATE-ISOLATE|cgnat"
/ip firewall filter add chain=$target action=drop dst-address="169.254.0.0/16" comment="MKD-POS-GATE-ISOLATE|link-local"

:local allowCount 0
:local body $resp
:while ([:len $body] > 0) do={
    :local nl [:find $body "\n"]
    :local line $body
    :if ([:typeof $nl] != "nil") do={
        :set line [:pick $body 0 $nl]
        :set body [:pick $body ($nl + 1) [:len $body]]
    } else={
        :set body ""
    }
    :if ([:len $line] > 2 and [:pick $line 0 2] = "M|") do={
        :local rest [:pick $line 2 [:len $line]]
        :local p1 [:find $rest "|"]
        :if ([:typeof $p1] != "nil") do={
            :local mac [:pick $rest 0 $p1]
            :local rest2 [:pick $rest ($p1 + 1) [:len $rest]]
            :local p2 [:find $rest2 "|"]
            :local expStr $rest2
            :if ([:typeof $p2] != "nil") do={ :set expStr [:pick $rest2 0 $p2] }

            :local macOk ([:len $mac] = 17)
            :if ($macOk) do={
                :if ($mac ~ "^[0-9A-F:]+") do={
                    :foreach pos in={2;5;8;11;14} do={
                        :if ([:pick $mac $pos ($pos + 1)] != ":") do={ :set macOk false }
                    }
                } else={
                    :set macOk false
                }
            }
            :if (($macOk = true) and ([:len $expStr] > 0) and ([:tostr [:tonum $expStr]] = $expStr)) do={
                :local exp [:tonum $expStr]
                :if (($exp > $nowEpoch) and ($allowCount < 2000)) do={
                    :do {
                        /ip firewall filter add chain=$target action=accept src-mac-address=$mac comment=($allowPrefix . "|" . $mac . "|" . $expStr)
                        :set allowCount ($allowCount + 1)
                    } on-error={
                        :log warning ("MKD-POS-GATE: could not add allow rule for " . $mac)
                    }
                }
            }
        }
    }
}

# Default deny closes the target chain (fail-closed).
/ip firewall filter add chain=$target action=drop comment="MKD-POS-GATE-DROP"

# ---------- 7) activate the rebuilt chain ----------
:if ([:len $jump] = 0) do={
    # First activation: insert before "established fwd" so Stop also cuts
    # already-established connections. Abort safely if that marker is missing.
    :local est [/ip firewall filter find where chain=forward and comment="established fwd"]
    :local estRule ""
    :foreach e in=$est do={ :if ([:len $estRule] = 0) do={ :set estRule $e } }
    :if ([:len $estRule] = 0) do={
        :log error "MKD-POS-GATE: forward rule 'established fwd' not found - gate not activated"
        :return ""
    }
    /ip firewall filter add chain=forward in-interface=$posInterface action=jump jump-target=$target comment=$jumpComment place-before=$estRule
    :set jump [/ip firewall filter find where comment=$jumpComment]
} else={
    /ip firewall filter set $jump jump-target=$target
}

# ---------- 8) clear the previously active chain ----------
:if ([:len $oldTarget] > 0) do={
    :local oldRules [/ip firewall filter find where chain=$oldTarget]
    :if ([:len $oldRules] > 0) do={ /ip firewall filter remove $oldRules }
}

:local mode "local-NTP"
:if ($ntpSynced = false) do={ :set mode "server-clock" }
:log info ("MKD-POS-GATE: policy active - " . $allowCount . " allowed of " . $seen . " seen POS client(s), clock=" . $mode)
