# =====================================================================
# MKD-WiFi - router -> dashboard voucher sync (chunked)
# ---------------------------------------------------------------------
# Sends every non-default MKD voucher (used and unused) plus the active
# hotspot session list to the MKD Edge Function. The server marks a
# voucher "used" only after first login or when Mikhmon has written an
# expiry timestamp; unused ones are counted but not listed.
#
# This script is read-only on the router: it does not change users,
# profiles, login methods, firewall or NAT. Current 199 hotspot users
# are preserved.
#
# INSTALL on the MKD router:
#   1. Replace apiKey with the MKD-WiFi network API key.
#   2. Create script "mkd-sync" from this file, run once.
#   3. Scheduler every 2m:
#        /system scheduler add name=mkd-sync interval=2m \
#          start-time=startup on-event="/system script run mkd-sync" \
#          policy=ftp,read,write,policy,test,sensitive
# =====================================================================

:local apiKey "REPLACE_WITH_MKD_NETWORK_API_KEY"
:local apiUrl "https://zmolotveyvkplfrgrqqw.supabase.co/functions/v1/mkd/api/mikhmon-sync"
:local chunkSize 150

:local actLines ""
:foreach a in=[/ip hotspot active find] do={
    :local au [/ip hotspot active get $a user]
    :if ([:len $au] > 0) do={
        :local am  [/ip hotspot active get $a mac-address]
        :local ai  [/ip hotspot active get $a address]
        :local aup [/ip hotspot active get $a uptime]
        :local aid [/ip hotspot active get $a idle-time]
        :set actLines ($actLines . "A|" . $au . "|" . $am . "|" . $ai . "|" . $aup . "|" . $aid . "\n")
    }
}

:local buf ""
:local count 0
:local sent 0
:foreach i in=[/ip hotspot user find] do={
    :local name [/ip hotspot user get $i name]
    :local com  [/ip hotspot user get $i comment]
    :local prof [/ip hotspot user get $i profile]
    :if ($prof != "default") do={
        :local pass [/ip hotspot user get $i password]
        :local mac  [/ip hotspot user get $i mac-address]
        :local dis  [/ip hotspot user get $i disabled]
        :local lim  [/ip hotspot user get $i limit-uptime]
        :local up   [/ip hotspot user get $i uptime]
        :set buf ($buf . "U|" . $name . "|" . $pass . "|" . $prof . "|" . $mac . "|" . $dis . "|" . $lim . "|" . $up . "|" . $com . "\n")
        :set count ($count + 1)
        :if ($count >= $chunkSize) do={
            :do {
                /tool fetch url=$apiUrl mode=https check-certificate=yes http-method=post \
                    http-header-field=("Content-Type:text/plain,x-api-key:" . $apiKey . ",Accept:application/json") \
                    http-data=($buf . $actLines . "F|1\n") keep-result=no
                :set sent ($sent + $count)
            } on-error={
                :log warning "MKD-SYNC: chunk upload failed"
            }
            :set buf ""
            :set count 0
        }
    }
}
:if ([:len $buf] > 0) do={
    :do {
        /tool fetch url=$apiUrl mode=https check-certificate=yes http-method=post \
            http-header-field=("Content-Type:text/plain,x-api-key:" . $apiKey . ",Accept:application/json") \
            http-data=($buf . $actLines . "F|1\n") keep-result=no
        :set sent ($sent + $count)
    } on-error={
        :log warning "MKD-SYNC: final chunk upload failed"
    }
}
:log info ("MKD-SYNC: sent " . $sent . " users")
