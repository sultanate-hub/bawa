# =====================================================================
# MKD-WiFi - subscription licence gate for the hotspot (fail-open)
# ---------------------------------------------------------------------
# The MKD Edge Function's /api/licence returns "active":true while the
# MKD subscription is active (status=active and paid_until > now) and
# the MKD network row is active. Once the N5,000 monthly subscription is
# due (1st of the month, 00:00 WAT, no grace) it returns "active":false.
#
#   explicit "active":false -> the hotspot is cut off with a top srcnat
#       block + forward drop, login methods are set to empty, and active
#       sessions/cookies are removed.
#   explicit "active":true  -> normal login methods are restored to
#       cookie,http-chap,http-pap,mac-cookie (never downgraded), blocks
#       are disabled and the normal hotspot page stays in place.
#   any other answer / network error -> FAIL-OPEN (hotspot left as is).
#
# It does NOT touch the POS VLAN, POS gate chains, MKD users or MKD
# voucher data, and it does not download or swap any maintenance page.
# Each network has its own licence endpoint and key.
#
# INSTALL / REINSTALL on the MKD router:
#   1. Replace apiKey with the MKD-WiFi network API key.
#   2. /system script add name=mkd-licence \
#        source=[/file get mkd-licence.rsc contents] \
#        policy=ftp,reboot,read,write,policy,test,password,sniff,sensitive,romon
#      /file remove mkd-licence.rsc
#   3. /system scheduler add name=mkd-licence interval=1m \
#        start-time=startup on-event="/system script run mkd-licence" \
#        policy=ftp,read,write,policy,test,sensitive
# =====================================================================

:local apiKey "REPLACE_WITH_MKD_NETWORK_API_KEY"
:local apiUrl "https://zmolotveyvkplfrgrqqw.supabase.co/functions/v1/mkd/api/licence"
:local hotspotServer "hs-bridge-LAN"
:local hotspotProfile "hs-profile"
:local normalLoginBy "cookie,http-chap,http-pap,mac-cookie"
:local hotspotNet "192.168.33.0/24"
:local hotspotNatComment "masquerade hotspot network"
:local blockNatComment "MKD-LICENCE-NOLINK"
:local lockComment "MKD-LICENCE-LOCK"
:local lanWanComment "LAN to WAN"
:local tmpFile "mkd-licence.txt"

:local f [/file find name=$tmpFile]
:if ([:len $f] > 0) do={ /file remove $f }

:local answer ""
:do {
    /tool fetch url=$apiUrl mode=https check-certificate=yes \
        http-header-field=("x-api-key:" . $apiKey . ",Accept:application/json") \
        dst-path=$tmpFile
    :set f [/file find name=$tmpFile]
    :if ([:len $f] > 0) do={
        :set answer [/file get $f contents]
        /file remove $f
    }
} on-error={
    :local f2 [/file find name=$tmpFile]
    :if ([:len $f2] > 0) do={ /file remove $f2 }
    :log warning "MKD-LIC: fetch failed - leaving hotspot as is (fail-open)"
    :return ""
}

# Fail-open: only an explicit "active":false locks the hotspot.
:local isActive true
:if ([:typeof [:find $answer "\"active\":false"]] != "nil") do={ :set isActive false }
:if ([:typeof [:find $answer "\"active\":true"]] != "nil") do={ :set isActive true }

:local hs [/ip hotspot find name=$hotspotServer]
:if ([:len $hs] = 0) do={
    :log error ("MKD-LIC: hotspot server not found: " . $hotspotServer)
    :return ""
}
:local prof [/ip hotspot profile find name=$hotspotProfile]
:if ([:len $prof] = 0) do={
    :log error ("MKD-LIC: hotspot profile not found: " . $hotspotProfile)
    :return ""
}

:local hsIface [/ip hotspot get $hs interface]
:local curLoginBy [/ip hotspot profile get $prof login-by]

:if ($isActive = false) do={
    # Ensure locked-state objects exist.
    :local rule [/ip firewall filter find where comment=$lockComment]
    :if ([:len $rule] = 0) do={
        :local lanWan [/ip firewall filter find where chain=forward and comment=$lanWanComment]
        :local marker ""
        :foreach e in=$lanWan do={ :if ([:len $marker] = 0) do={ :set marker $e } }
        :if ([:len $marker] > 0) do={
            /ip firewall filter add chain=forward in-interface=$hsIface action=drop comment=$lockComment place-before=$marker
        } else={
            /ip firewall filter add chain=forward in-interface=$hsIface action=drop comment=$lockComment
        }
        :set rule [/ip firewall filter find where comment=$lockComment]
    }
    :local blockNat [/ip firewall nat find where comment=$blockNatComment]
    :if ([:len $blockNat] = 0) do={
        /ip firewall nat add chain=srcnat action=accept src-address=$hotspotNet comment=$blockNatComment
        :set blockNat [/ip firewall nat find where comment=$blockNatComment]
    }
    :do { /ip firewall nat move $blockNat destination=0 } on-error={}

    :local hsNat [/ip firewall nat find where comment=$hotspotNatComment]
    :if ([:len $hsNat] > 0) do={ /ip firewall nat set $hsNat disabled=yes }
    /ip firewall nat set $blockNat disabled=no
    /ip firewall filter set $rule disabled=no

    :if ($curLoginBy != "") do={
        /ip hotspot profile set $prof login-by=""
        :log warning "MKD-LIC: hotspot logins disabled (emergency lock)"
    }
    :do { /ip hotspot active remove [/ip hotspot active find] } on-error={}
    :do { /ip hotspot cookie remove [/ip hotspot cookie find] } on-error={}
    :log warning "MKD-LIC: hotspot internet blocked (no NAT)"
}

:if ($isActive = true) do={
    :local rule [/ip firewall filter find where comment=$lockComment]
    :if ([:len $rule] > 0) do={ /ip firewall filter set $rule disabled=yes }
    :local blockNat [/ip firewall nat find where comment=$blockNatComment]
    :if ([:len $blockNat] > 0) do={ /ip firewall nat set $blockNat disabled=yes }
    :local hsNat [/ip firewall nat find where comment=$hotspotNatComment]
    :if ([:len $hsNat] > 0) do={ /ip firewall nat set $hsNat disabled=no }

    if ($curLoginBy != $normalLoginBy) do={
        /ip hotspot profile set $prof login-by=$normalLoginBy
        :log warning "MKD-LIC: hotspot login methods restored"
    }
    :local hsDisabled false
    :do { :set hsDisabled [/ip hotspot get $hs disabled] } on-error={}
    :if ($hsDisabled = true) do={ /ip hotspot enable $hs }
}
