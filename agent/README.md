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

## Install without questions

As administrator:

```
itops-agent.exe install --server https://console.example.com --key itops_...
```

| Option | Use |
| --- | --- |
| `--fingerprint` | Certificate fingerprint of a console in the local network |
| `--kind` | `computer`, `laptop`, `server` or `pos`, when the automatic choice is wrong. Lost contact with a `server` is a critical alert, so use it for a PC that must always be on. |

A key in a script can be read by everyone who can read the script. Do not put one in a Group Policy script in SYSVOL, which every domain user can read. Use a share that only administrators and the computers can open.

`itops-agent status` shows the settings and sends a report. `itops-agent show` prints what would be sent and sends nothing. `itops-agent uninstall` removes the agent.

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

Apart from the readings, which go with every report, these are read every 15 minutes, and missing updates every 6 hours.

It does not read the contents of files, browsing or anything on the screen. The path of a program that one user installed can hold that user's name.

## What it cannot see

- Programs that run without being installed, and apps from the Microsoft Store
- Processor temperature. Windows has no reliable way to read it.
- On Windows Server, whether an antivirus other than Microsoft Defender is up to date
- A new program that was already there at the first report. The first list of each computer is the starting point.

## Security

- **It only sends.** It opens no port and takes no commands from the console. The only thing it reads in an answer is when to report next.
- **Reports are encrypted.** It refuses `http://`, except to the same computer, and it does not follow redirects. A console in the local network has its own certificate, and the agent accepts only the one whose fingerprint was confirmed.
- **The key is protected on the PC.** Only administrators and the system can open the settings file. On Windows the key in it is also encrypted for that PC, so a copy of the file is of no use elsewhere. An administrator of that PC can still get at the key.
- **A key can only send reports.** It cannot read anything from the console. Someone who steals it could send false reports for that one branch, so switch a key off when a PC is lost. One key for each PC, or for a small group, keeps that simple.
- The service runs as the Windows system account, which Windows requires for reading disk health.

## When something is wrong

The log is `C:\Program Files\ITOps Agent\agent.log`. On Linux use `journalctl -u itops-agent`. If the console cannot be reached, the agent keeps trying and sends the current state when it is back.

If Windows needs a proxy to reach the internet, set the system variable `HTTPS_PROXY`.

## Work on it

Needs Go 1.27. `go test .` runs the tests and `./build.sh` builds the programs into `dist/`. `go test -tags e2e -run E2E .` installs and removes the real service, so run it only on a machine that may be changed. The workflow does that on Windows Server 2022 and 2025 and on Ubuntu.
