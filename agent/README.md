# Monitoring agent for PCs and servers

A small program that runs as a service and reports its own computer to the console: details, disks, memory, protection, faults, and the programs and services on it. It works with the online console and with a console inside the hotel's own network. It needs no internet for the second one.

Runs on 64-bit Windows 10, Windows 11 and Windows Server 2016 or newer. It also runs on 64-bit Linux with systemd, where it reports less: no disk health, protection, updates, faults or programs.

## Install on one computer

1. In the console, open **Agent keys** and create a key for the branch. It is shown once.
2. Copy `itops-agent.exe` to the PC and open it. Windows asks for administrator rights.
3. Type the console's address and paste the key.
4. For a console in the local network, compare the certificate fingerprint with the one in the console's Start window, and type `yes` only if they are the same.

The agent sends a real report before it installs anything, so a wrong address or key shows at once. The computer then appears under **Monitored devices**. Open the program again to change the address or key.

The program is not signed yet, so Windows SmartScreen may warn about an unknown publisher. Compare the file with `SHA256SUMS.txt` before you choose **More info**, **Run anyway**: `Get-FileHash itops-agent.exe`

## Check printers, switches and other devices

One computer in each branch can also check the devices that cannot run an agent. Choose a server or a PC that is always on and that can reach these devices: a firewall between VLANs may have to allow it.

1. In the console, open **Monitored devices** and choose **Device list for a collector**. The list holds the assets of the branch that are in service and have an IP address.
2. Look through the list in Excel if you like, and save it as CSV. The columns are `id`, `name`, `type`, `ip` and `port`. Leave `id` empty for a device that has no asset record. `port` is only for a device that ignores pings and the usual ports.
3. Put the file in the same folder as `itops-agent.exe` on that computer, open the program and type `yes` when it asks about the list.

To change the list later, do the same again. `itops-agent check list.csv` tries every device at once and shows the result, without sending anything.

| | |
| --- | --- |
| Connection | A ping every 30 seconds, and if there is no answer, a try to connect to the usual ports. After three checks without an answer, about a minute and a half, the console shows the device as not reachable. Two answers in a row clear it. |
| Unstable connection | Three drops within an hour, or a fifth of the last 20 checks without an answer |
| Printers | Toner and other supplies, paper jam, open door and similar, serial number and model, every 5 minutes over SNMP |
| Switches, access points and others | Description, model, serial number and time since the last start, every hour over SNMP |

SNMP must be switched on in the printer, for reading only. The agent uses SNMP version 2c or 1, which is **not encrypted**: someone who can listen in that network can read the community, which works like a password. Use a community that can only read, and keep printers and switches in a VLAN without guests. If it is not `public`, give it at installation. SNMP version 3 is not supported yet.

A PC in the list that has its own agent stays one device in the console and gives one alert. A PC without an agent may simply be switched off, so that is only a warning.

One computer can check 1000 devices. Only IPv4 addresses can be checked.

## Watch for unknown devices

The same computer can watch networks and report every device in them, so the console can show one that nobody approved.

- When you download the device list, choose the networks to watch. They come from the VLAN map. Or add a line to the list with the type `network` and an address such as `10.1.10.0/24`, from /16 to /30.
- **Leave guest networks out**, also as a part of a larger network. Every guest's phone there would be unknown.
- Every 15 minutes the agent pings each address and then reads which MAC address answered for it. For the network that the computer itself is in, that is enough. A router does not pass MAC addresses on, so for other networks the switch or firewall that routes between them must be in the device list, with SNMP on.
- Everything found in the first day counts as known. Look through that list once.
- `itops-agent check list.csv` shows how many devices it finds in each network.

A device is told by its MAC address. Someone who copies the address of a known device is not noticed, so this does not replace network access control (802.1X) on the switches. Phones that make up a new address for a network show as new again. An intrusion detection system may notice the pings, so tell whoever runs it.

## Install without questions

As administrator:

```
itops-agent.exe install --server https://console.example.com --key itops_...
```

| Option | Use |
| --- | --- |
| `--fingerprint` | Certificate fingerprint of a console in the local network |
| `--devices` | Device list for a computer that checks other devices. Without it, a list from before stays in use. |
| `--snmp-community` | Read community of printers and switches, when it is not `public` |
| `--kind` | `computer`, `laptop`, `server` or `pos`, when the automatic choice is wrong. Lost contact with a `server` is a critical alert, so use it for a PC that must always be on. |

A key in a script can be read by everyone who can read the script. Do not put one in a Group Policy script in SYSVOL, which every domain user can read. Use a share that only administrators and the computers can open.

`itops-agent status` shows the settings and sends a report. `itops-agent show` prints what would be sent and sends nothing. `itops-agent devices list.csv` changes the device list and `itops-agent devices off` stops the checks. `itops-agent uninstall` removes the agent.

## What it sends

- Computer name, IP and MAC address, serial number, maker, model, Windows version, processor and memory modules
- Size, free space and health of the disks. Health comes from Windows. A hardware RAID controller often hides it.
- Memory and processor use, averaged over five minutes, and time since the last start
- Disk temperature and wear, where the disk tells them
- Whether an antivirus and the firewall are on, and whether the antivirus is up to date
- Missing security updates, the last search for updates, and whether a restart is needed
- Services that should run but are stopped
- Unexpected restarts in the last 7 days, and disk and hardware errors that Windows logged in the last 24 hours
- Installed programs with version and maker, and Windows services with their file. They are sent when they change, and once a day.
- That the computer is being switched off or going to sleep, so the console can tell this from a lost connection

A computer with a device list also sends, for each device in it, the name, type and address from the list, whether and how fast it answers, and what it says about itself over SNMP. If it watches networks, it also sends the MAC address, IP address and name of every device it finds there.

Apart from the readings, which go with every report, these are read every 15 minutes, and missing updates every 6 hours.

It does not read the contents of files, browsing or anything on the screen. The path of a program that one user installed can hold that user's name.

## What it cannot see

- Programs that run without being installed, and apps from the Microsoft Store
- Processor temperature. Windows has no reliable way to read it.
- On Windows Server, whether an antivirus other than Microsoft Defender is up to date
- A new program that was already there at the first report. The first list of each computer is the starting point.

## Security

- **It takes no orders.** It opens no port and takes no commands from the console, so the console cannot make it check other addresses. Only an administrator of the computer can change its device list. The checks ask devices for information and never change a setting. The only thing it reads in an answer is when to report next.
- **Reports are encrypted.** It refuses `http://`, except to the same computer, and it does not follow redirects. A console in the local network has its own certificate, and the agent accepts only the one whose fingerprint was confirmed.
- **The key is protected on the PC.** Only administrators and the system can open the settings file. On Windows the key and the SNMP community in it are also encrypted for that PC, so a copy of the file is of no use elsewhere. An administrator of that PC can still get at the key.
- **A key can only send reports.** It cannot read anything from the console. Someone who steals it could send false reports for that one branch, so switch a key off when a PC is lost. One key for each PC, or for a small group, keeps that simple.
- The service runs as the Windows system account, which Windows requires for reading disk health.

## When something is wrong

The log is `C:\Program Files\ITOps Agent\agent.log`. On Linux use `journalctl -u itops-agent`. If the console cannot be reached, the agent keeps trying and sends the current state when it is back.

If Windows needs a proxy to reach the internet, set the system variable `HTTPS_PROXY`.

## Work on it

Needs Go 1.27. `go test .` runs the tests and `./build.sh` builds the programs into `dist/`. `go test -tags e2e -run E2E .` installs and removes the real service, so run it only on a machine that may be changed. The workflow does that on Windows Server 2022 and 2025 and on Ubuntu.
