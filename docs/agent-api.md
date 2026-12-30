# Agent API, version 1

This is the contract for the monitoring agent (runs on a PC or server and reports on itself) and the network collector (runs in a branch and reports on printers, switches, access points, phones and anything else it can reach). The agent is in [`agent/`](../agent/README.md). The collector is not built yet.

## Keys

A manager creates a key on the **Agent keys** page. Each key belongs to one branch, so a report never names a hotel or branch. A key can only send reports. It is shown once, stored as a hash, and can be switched off.

## Send a report

`POST /api/agent/v1/report` with `Authorization: Bearer itops_…` and a JSON body of 2 MB at most.

```json
{
  "source": "collector",
  "devices": [
    {
      "uid": "serial:PRN-77",
      "kind": "printer",
      "hostname": "lobby-printer",
      "ip": "10.10.20.40",
      "mac": "00:11:22:AA:BB:CC",
      "serial": "PRN-77",
      "manufacturer": "Example",
      "model": "P-100",
      "reachable": true,
      "readings": { "supplies": [{ "name": "Black toner", "percent": 8 }] }
    }
  ]
}
```

The answer is `{ "accepted": 1, "nextReportSeconds": 300 }`. Send the next report after that many seconds. If one device in a report is wrong, nothing in the report is saved and the `400` answer says which device and why. `401` means the key is wrong or switched off.

| Field | Meaning |
| --- | --- |
| `source` | `agent` or `collector` |
| `devices` | 1 to 500 devices |
| `uid` | Required. An id that stays the same for this device in this branch, up to 200 characters. Use the serial number or MAC address where possible, not the IP address. |
| `kind` | `computer`, `laptop`, `server`, `printer`, `switch`, `firewall`, `access-point`, `phone`, `ups`, `camera`, `tv`, `pos` or `other` |
| `hostname`, `ip`, `mac`, `serial`, `manufacturer`, `model`, `os` | Details, all optional |
| `reachable` | `false` when a collector tried and could not reach the device. The default is `true`. |
| `inventory` | Any object with further details, such as processor or installed memory |
| `readings.disks` | List of `{ name, totalBytes, freeBytes, health, temperatureC, wearPercent }` |
| `readings.memory` | `{ totalBytes, usedBytes }` |
| `readings.supplies` | List of `{ name, percent }`, where `percent` is what is left. Leave `percent` out when the printer does not say. |
| `readings.system` | The condition of a computer: `antivirus` `{ name, enabled, upToDate }`, `firewallOff` (list of network types), `missingUpdates`, `missingUpdateDays`, `updateCheckDays`, `restartPending`, `stoppedServices` (list of names), `unexpectedRestarts7d`, `diskErrors24h`, `hardwareErrors24h`. Leave out what is not known. It replaces the last one as a whole. |
| `programs`, `services` | Complete lists of `{ name, version, origin }`, up to 3000 each. `origin` is the maker of a program or the file of a service. Send them when they change and once a day, not in every report. |
| `readings.cpuPercent`, `readings.uptimeSeconds`, `readings.latencyMs` | Numbers |

Fields that are left out keep their last known value, so an unreachable device can be sent as just `uid` and `reachable: false`.

## What the server does with it

- **Status.** `online`; `unreachable` when the last report said so; `silent` when nothing has reported on the device for 15 minutes; `off` in place of `silent` when the last report had `inventory.powerState` set to `shutdown` or `sleep`. The agent sends that as its last words and `running` in every other report. A collector should send every device it knows in every report, including the unreachable ones.
- **Asset match.** A device is matched to an asset when exactly one asset in the branch has the same serial number. Otherwise someone can use **Add to assets**.
- **Alerts.** Worked out from the latest report each time someone looks, and every minute for the [alert emails](alert-emails.md) (`src/alerts.js`): less than 10% free on a disk (critical below 5%), a disk that reports bad health, memory 90% used (critical from 95%), a device that cannot be reached, a computer that lost contact (critical for a server), and the condition of a computer (`src/system-alerts.js`). Each hotel can change the rules. `health` is one of `Healthy`, `Warning`, `Unhealthy`, `Failure predicted` or `Unknown`.
- **New software.** The first list of programs or services from a device is its starting point. What appears later raises an alert until someone approves it for the hotel under **New software**. Versions do not count, so an update is not new. A program from another maker, or a service with another file, is.
- **Not built yet.** Alerts for toner, messages by phone, the history of readings and connection drops, and updating the matched asset record.
