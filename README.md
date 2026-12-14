# signalk-shrpi-monitor
Signal K Node Server Plugin for Sailor Hat monitoring (based on signalk-rpi-monitor)

Reports:
- Input Voltage
- SuperCaps Voltage
- Input Amperage
- MCU temperature (Kelvin)
- System Status 

In order for the plugin to work, the [Sailor Hat software](https://docs.hatlabs.fi/sh-rpi/docs/software/)
must be installed and configured on the host device.


## Configuring Access To Socket

Additionally the unix socket for accessing data must be
available to the SignalK service. This is configurable
through the plugin options. If you are running SignalK
in a docker container, make sure to pass the socket into
the container.

If you are using docker-compose, you can reference the socket like this:

```yaml
  signalk:
    image: signalk/signalk-server:latest
    ...
    volumes:
      - /var/run/shrpid.sock:/var/run/shrpid.sock
      ...
```

### Access to the socket

You will also need to grant permissions to the socket to be used by non-root user, since
the default permissions for the socket are root. Since the socket is recreated each time
the service is reloaded, you need to adjust the group used for the socket to be the
default user (1000)'s group:

```bash
sudo nano /lib/systemd/system/shrpid.service
```

Then edit the line under `[Service]` to add a new parameter:

```
ExecStart=/usr/local/bin/shrpid -s /var/run/shrpid.sock -g {group_name}
```

Save the file, then you can reload systemctl and restart the service:

```
sudo systemctl daemon-reload
sudo systemctl restart shrpid
```

After this the SignalK server will have access to the socket to be able
to read and write, which is required to retrieve data from the daemon.

If this is configured incorrectly, the plugin's status in the Signal K admin UI
(Server → Plugin Config) shows an error, and the server log contains a line like:

```
Unable to read Sailor Hat data from /var/run/shrpid.sock: connect EACCES /var/run/shrpid.sock
```

## Plugin status

The plugin reports its health in the Signal K admin UI. It shows
"Receiving data from /var/run/shrpid.sock" while readings succeed, and an error
when the daemon can't be reached, doesn't answer within a few seconds, or returns
data that can't be parsed. The status only changes when the state changes, so a
daemon that stays down doesn't flood the log.

## Changelog

### 1.0.1

- Fixed polling that kept running after the plugin was stopped, and that
  started an extra poll loop each time the plugin was restarted or its
  settings were saved.
- A poll is now skipped if the previous one is still waiting on the daemon.
- Requests to the daemon now time out (between 1 and 5 seconds, following
  the sample rate) instead of waiting forever.
- The plugin now shows an error in the admin UI when the daemon is
  unreachable or returns bad data, and a status message when readings succeed.
- Debug output now uses Signal K's built-in plugin debug logging (enable it
  from the plugin's debug toggle in the admin UI) instead of the `debug` package.
- The state and enabled-flag paths no longer advertise the invalid unit
  `"string"` in their metadata; they carry a description instead.
- Requires Node.js 18 or newer.




Big thanks people who developed the previous generations of monitoring for the Raspberry Pi.
This code is based on:
https://github.com/sberl/signalk-rpi-monitor
https://github.com/nmostovoy/signalk-raspberry-pi-monitoring
https://github.com/sbender9/signalk-raspberry-pi-temperature
