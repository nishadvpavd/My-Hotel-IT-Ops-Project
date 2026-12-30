# Agent API, version 1

This is the contract for the monitoring agent (runs on a PC or server and reports on itself) and the network collector (runs in a branch and reports on printers, switches, access points, phones and anything else it can reach). Both are in [`agent/`](../agent/README.md): the collector is an agent with a device list.

## Keys

A manager creates a key on the **Agent keys** page. Each key belongs to one branch, so a report never names a hotel or branch. A key can only send reports. It is shown once, stored as a hash, and can be switched off.

## Send a report

`POST /api/agent/v1/report` with `Authorization: Bearer itops_…` and a JSON body of 2 MB at most.

```json
{
  "source": "collector",
  "devices": [
    {
      "uid": "asset:0b9f2f0e-6d7b-4c43-9a55-1c1d6d0c7a11",
      "kind": "printer",
      "hostname": "lobby-printer",
      "ip": "10.10.20.40",
      "mac": "00:11:22:AA:BB:CC",
      "serial": "PRN-77",
      "manufacturer": "Example",
      "model": "P-100",
      "reachable": true,
      "inventory": { "collector": "serial:ABC1234" },
      "readings": { "supplies": [{ "name": "Black toner", "percent": 8 }], "latencyMs": 2.5, "lossPercent": 0, "dropsLastHour": 0 }
    }
  ]
}
```

The answer is `{ "accepted": 1, "nextReportSeconds": 300 }`. Send the next report after that many seconds. If one device in a report is wrong, nothing in the report is saved and the `400` answer says which device and why. `401` means the key is wrong or switched off.

| Field | Meaning |
| --- | --- |
| `source` | `agent` or `collector` |
| `devices` | 1 to 500 devices |
| `uid` | Required. An id that stays the same for this device in this branch, up to 200 characters. Never the IP address. An agent uses `serial:…`, so a collector must use something else, or it would overwrite the agent's record: `asset:` with the id of the asset record, or `check:` with a name. |
| `kind` | `computer`, `laptop`, `server`, `printer`, `switch`, `firewall`, `access-point`, `phone`, `ups`, `camera`, `tv`, `pos` or `other` |
| `hostname`, `ip`, `mac`, `serial`, `manufacturer`, `model`, `os` | Details, all optional |
| `reachable` | `false` when a collector tried and could not reach the device. The default is `true`. |
| `inventory` | Any object with further details, such as processor or installed memory |
| `readings.disks` | List of `{ name, totalBytes, freeBytes, health, temperatureC, wearPercent }` |
| `readings.memory` | `{ totalBytes, usedBytes }` |
| `readings.supplies` | List of `{ name, percent }`, where `percent` is what is left. Leave `percent` out when the printer does not say. |
| `readings.printerErrors` | What a printer says is wrong: `noPaper`, `lowToner`, `noToner`, `doorOpen`, `jammed`, `offline`, `serviceRequested`, `inputTrayMissing`, `outputTrayMissing`, `markerSupplyMissing` or `outputFull`. Send an empty list when nothing is wrong. |
| `readings.lossPercent`, `readings.dropsLastHour` | Share of recent checks without an answer, and how often the connection was lost in the last hour |
| `inventory.collector` | The `uid` of the agent on the computer that did the check. It lets the console show one alert when that computer stops. |
| `readings.system` | The condition of a computer: `antivirus` `{ name, enabled, upToDate }`, `firewallOff` (list of network types), `missingUpdates`, `missingUpdateDays`, `updateCheckDays`, `restartPending`, `stoppedServices` (list of names), `unexpectedRestarts7d`, `diskErrors24h`, `hardwareErrors24h`. Leave out what is not known. It replaces the last one as a whole. |
| `programs`, `services` | Complete lists of `{ name, version, origin }`, up to 3000 each. `origin` is the maker of a program or the file of a service. Send them when they change and once a day, not in every report. |
| `seen` | Next to `devices`, only from a collector that watches networks: `{ networks: [{ name, cidr, found }], devices: [{ mac, ip, name }] }`, up to 64 networks from /16 to /30 and 5000 devices. `devices` may then be empty. Addresses outside these networks are dropped. |
| `readings.cpuPercent`, `readings.uptimeSeconds`, `readings.latencyMs` | Numbers |

Fields that are left out keep their last known value, so an unreachable device can be sent as just `uid` and `reachable: false`.

## What the server does with it

- **Status.** `online`; `unreachable` when the last report said so; `silent` when nothing has reported on the device for 15 minutes; `off` in place of `silent` when the last report had `inventory.powerState` set to `shutdown` or `sleep`. The agent sends that as its last words and `running` in every other report. A collector should send every device it knows in every report, including the unreachable ones. It can send single devices in between when their connection changes.
- **One computer, one device.** When a collector also checks a computer that has an agent, the console shows only the agent's record. They are matched by asset, serial number, MAC address or, for computers, IP address in the same branch. The collector then only adds whether the computer still answers on the network.
- **Asset match.** A device with the uid `asset:<id>` belongs to that asset. Any other device is matched to an asset when exactly one asset in the branch has the same serial number. Otherwise someone can use **Add to assets**.
- **Alerts.** Worked out from the latest report each time someone looks, and every minute for the [alert emails](alert-emails.md) (`src/alerts.js`): less than 10% free on a disk (critical below 5%), a disk that reports bad health, memory 90% used (critical from 95%), a device that cannot be reached, a computer that lost contact (critical for a server), the condition of a computer (`src/system-alerts.js`), less than 10% toner, printer errors, and an unstable connection (3 drops in an hour, or 20% of checks lost). The rules are in `RULES`, and each hotel can have its own. One cause gives one alert: a branch without internet, or a collector that stopped, is not one alert for each device. `health` is one of `Healthy`, `Warning`, `Unhealthy`, `Failure predicted` or `Unknown`.
- **New software.** The first list of programs or services from a device is its starting point. What appears later raises an alert until someone approves it for the hotel under **New software**. Versions do not count, so an update is not new. A program from another maker, or a service with another file, is.
- **Unknown devices.** A device in `seen` is told by its MAC address. What is found in the first day of a network is its starting point. What appears later raises an alert for as long as it was seen in the last day, until someone approves it for the hotel under **Unknown devices**. A computer whose agent reports that MAC address is known. Unknown devices that stay away for 30 days are deleted.
- **Not built yet.** Messages by phone, the history of readings and connection drops, and updating the matched asset record.
