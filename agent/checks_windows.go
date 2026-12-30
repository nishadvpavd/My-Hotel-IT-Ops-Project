package main

import "time"

// Each part stands alone, so that one that this Windows does not have leaves the others intact.
const systemQuery = `$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false
$boot=(Get-CimInstance Win32_OperatingSystem).LastBootUpTime
function Products($class){ try { ,@(Get-CimInstance -Namespace root\SecurityCenter2 $class | ForEach-Object { [pscustomobject]@{Name="$($_.displayName)";State=[uint32]$_.productState} }) } catch { ,@() } }
$defender=$null
try { $m=Get-MpComputerStatus; $defender=[pscustomobject]@{On=[bool]($m.AntivirusEnabled -and $m.RealTimeProtectionEnabled);Passive=("$($m.AMRunningMode)" -match 'Passive|EDR');SignatureAge=[int][math]::Min([double]$m.AntivirusSignatureAge,9999)} } catch {}
$other=''
try { foreach($d in Get-CimInstance Win32_SystemDriver -Filter "State='Running'"){ if($d.Name -ne 'WdFilter'){
  $g=(Get-ItemProperty -LiteralPath "HKLM:\SYSTEM\CurrentControlSet\Services\$($d.Name)" -ErrorAction SilentlyContinue).Group
  if($g -eq 'FSFilter Anti-Virus'){ $other="$($d.DisplayName)"; break } } } } catch {}
$firewall=$null; try { $firewall=@(Get-NetFirewallProfile -PolicyStore ActiveStore | ForEach-Object { [pscustomobject]@{Name="$($_.Name)";On=([int]$_.Enabled -eq 1)} }) } catch {}
$service=$null; try { $service=((Get-Service MpsSvc).Status -eq 'Running') } catch {}
$restart=$null; try { $restart=(Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') -or (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') } catch {}
$stopped=$null; try { $stopped=@(Get-CimInstance Win32_Service -Filter "StartMode='Auto' AND State='Stopped'" | Where-Object { $_.Name -notmatch '_[0-9a-f]{4,}$' } | ForEach-Object {
  [pscustomobject]@{Name="$($_.Name)";Title="$($_.DisplayName)";Exit=[uint32]$_.ExitCode;Delayed=[bool]$_.DelayedAutoStart
    Trigger=(Test-Path -LiteralPath "HKLM:\SYSTEM\CurrentControlSet\Services\$($_.Name)\TriggerInfo")} }) } catch {}
function Events($filter,$from){ try { @(Get-WinEvent -FilterHashtable $filter -MaxEvents 1000 | Where-Object { $from -contains $_.ProviderName }).Count } catch { if("$($_.FullyQualifiedErrorId)" -match '^NoMatching'){ 0 } else { $null } } }
$week=(Get-Date).AddDays(-7); $day=(Get-Date).AddDays(-1)
ConvertTo-Json -Compress -Depth 5 ([pscustomobject]@{
  Center=[pscustomobject]@{Antivirus=(Products AntiVirusProduct);Firewall=(Products FirewallProduct)}
  Defender=$defender;OtherAntivirus=$other;Firewall=$firewall;FirewallService=$service;RestartPending=$restart;Stopped=$stopped
  UnexpectedRestarts=(Events @{LogName='System';Id=41;StartTime=$week} @('Microsoft-Windows-Kernel-Power'))
  DiskErrors=(Events @{LogName='System';Id=7,52,55;StartTime=$day} @('disk','Ntfs','Microsoft-Windows-Ntfs'))
  HardwareErrors=(Events @{LogName='System';Level=1,2;StartTime=$day} @('Microsoft-Windows-WHEA-Logger'))
  UptimeMinutes=((Get-Date)-$boot).TotalMinutes})`

// The search uses what Windows found the last time it looked, so it causes no traffic. It counts security and
// critical updates only: definitions, drivers and optional updates come and go every day.
const updatesQuery = `$ErrorActionPreference='Stop'
$check=$null; try { $t=[datetime](New-Object -ComObject Microsoft.Update.AutoUpdate).Results.LastSearchSuccessDate; if($t.Year -gt 2000){ $check=[int][math]::Max(0,[math]::Floor(((Get-Date).ToUniversalTime()-$t).TotalDays)) } } catch {}
$count=$null; $oldest=$null; $why=''
try { $s=(New-Object -ComObject Microsoft.Update.Session).CreateUpdateSearcher(); $s.Online=$false
  $wanted='0fa1201d-4330-4fa8-8ae9-b877473b6441','e6cf1350-c01b-414d-a61f-263d14d133b4'
  $n=0; $first=$null
  foreach($u in $s.Search("IsInstalled=0 and IsHidden=0 and Type='Software'").Updates){
    $hit=$false; foreach($c in $u.Categories){ if($wanted -contains "$($c.CategoryID)"){ $hit=$true } }
    if($hit){ $n++; if($null -eq $first -or $u.LastDeploymentChangeTime -lt $first){ $first=$u.LastDeploymentChangeTime } } }
  $count=$n; if($first){ $oldest=[int][math]::Max(0,[math]::Floor(((Get-Date)-$first).TotalDays)) } } catch { $why="$($_.Exception.Message)" }
ConvertTo-Json -Compress ([pscustomobject]@{Error=$why;Missing=$count;OldestDays=$oldest;CheckDays=$check})`

func readSystemState() (systemState, error) {
	out, err := powershell(systemQuery, 90*time.Second)
	if err != nil {
		return systemState{}, err
	}
	return parseSystemState(out)
}

func readUpdates() (updateState, error) {
	out, err := powershell(updatesQuery, 110*time.Second)
	if err != nil {
		return updateState{}, err
	}
	return parseUpdates(out)
}
