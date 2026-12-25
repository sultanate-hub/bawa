# =====================================================================
# MKD-WiFi POS client inventory sync (SAFE / NO GATING)
# ---------------------------------------------------------------------
# Sends every currently active device found on the POS VLAN
# (vlan-pos, 192.168.20.0/24, ARP status reachable/delay/probe) to the
# MKD dashboard. The server saves each device as a live POS client
# immediately and returns the current allow policy; this script does
# NOT change firewall rules, NAT or internet access.
#
# Use this script to verify inventory sync before approving live POS
# gating. When mkd-pos-gate is installed and enabled, disable this
# script's scheduler because the gate script performs the same sync
# plus policy enforcement.
#
# INSTALL on the MKD router:
#   1. Replace apiKey with the MKD-WiFi network API key (local handoff
#      credentials document; never commit the real key).
#   2. Upload this file, then create the script from its contents:
#        /system script add name=mkd-pos-inventory \
#          source=[/file get mkd-pos-inventory.rsc contents] \
#          policy=ftp,reboot,read,write,policy,test,password,sniff,sensitive,romon
#        /file remove mkd-pos-inventory.rsc
#   3. Scheduler every 30s:
#        /system scheduler add name=mkd-pos-inventory interval=30s \
#          start-time=startup \
#          on-event="/system script run mkd-pos-inventory" \
#          policy=ftp,read,write,policy,test,sensitive
# =====================================================================

:local apiKey "REPLACE_WITH_MKD_NETWORK_API_KEY"
:local apiUrl "https://zmolotveyvkplfrgrqqw.supabase.co/functions/v1/mkd/api/pos/sync?format=text"
:local posInterface "vlan-pos"
:local dhcpServer "pos-dhcp"
:local tmpFile "mkd-pos-inventory.txt"

# ---------- collect currently active POS VLAN devices ----------
:local lines ""
:local count 0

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
                :set count ($count + 1)
            }
        }
    }
}
:if ([:len $lines] = 0) do={ :set lines "EMPTY\n" }

# ---------- upload inventory; no router policy is changed here ----------
:local f [/file find name=$tmpFile]
:if ([:len $f] > 0) do={ /file remove $f }

:do {
    /tool fetch url=$apiUrl mode=https check-certificate=yes http-method=post \
        http-header-field=("Content-Type:text/plain,x-api-key:" . $apiKey . ",Accept:text/plain") \
        http-data=$lines dst-path=$tmpFile
    :set f [/file find name=$tmpFile]
    :if ([:len $f] > 0) do={
        :local resp [/file get $f contents]
        /file remove $f
        :if ([:len $resp] >= 3 and [:pick $resp 0 3] = "OK|") do={
            :local nl [:find $resp "\n"]
            :local head $resp
            :if ([:typeof $nl] != "nil") do={ :set head [:pick $resp 0 $nl] }
            :log info ("MKD-POS-INV: synced " . $count . " POS client(s) - " . $head)
        } else={
            :log warning "MKD-POS-INV: unexpected response from dashboard"
        }
    } else={
        :log warning "MKD-POS-INV: empty sync response"
    }
} on-error={
    :log warning "MKD-POS-INV: sync failed - will retry"
    :local f2 [/file find name=$tmpFile]
    :if ([:len $f2] > 0) do={ /file remove $f2 }
}
