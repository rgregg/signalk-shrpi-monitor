/*
 * Copyright 2024 Ryan Gregg (ryan@ryangregg.com)
 * This plugin is a modiifed version of:
 * https://github.com/sberl/signalk-rpi-monitor
 * 
 * Copyright 2022 Steve Berl (steveberl@gmail.com)
 * This plugin is a modified version of:
 * https://github.com/nmostovoy/signalk-raspberry-pi-monitoring
 *
 * which is a modified version of
 * https://github.com/sbender9/signalk-raspberry-pi-temperature
 *
 * So a big thank you to those who built the foundation on which I am 
 * adding to.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0

 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

const http = require('http');

// How long a single request to the daemon may take. The timeout follows the
// poll interval, clamped to this range.
const MIN_REQUEST_TIMEOUT_MS = 1000;
const MAX_REQUEST_TIMEOUT_MS = 5000;

module.exports = function(app) {
  var plugin = {};
  var timer = null;
  // Incremented on every start/stop so late responses from a previous run
  // are ignored instead of being published or changing plugin status.
  var generation = 0;
  var activeRequests = new Set();

  plugin.id = "signalk-shrpi-monitor"
  plugin.name = "Sailor Hat monitor"
  plugin.description = "Signal K Node Server Plugin for Sailor Hat montioring"

  plugin.schema = {
    type: "object",
    description: "Configure the options for requesting and reporting data from the Sailor Hat board.",
    properties: {
      default_socket: {
        title: "UNIX socket for Sailor Data data",
        type: "string",
        default: "/var/run/shrpid.sock"
      },
      path_mcu_temp: {
        title: "SignalK Path for MCU temperature (K)",
        type: "string",
        default: "environment.sailorhat.mcu.temperature",
      },
      path_input_voltage: {
        title: "SignalK Path for input voltage (V)",
        type: "string",
        default: "environment.sailorhat.input.voltage",
      },
      path_input_amps: {
        title: "SignalK Path for current input (A)",
        type: "string",
        default: "environment.sailorhat.input.amps",
      },
      path_caps_voltage: {
        title: "SignalK Path for super-capacitor voltage (V)",
        type: "string",
        default: "environment.sailorhat.capacitor.voltage",
      },
      path_shrpi_state: {
        title: "SignalK Path for Sailor Hat state",
        type: "string",
        default: "environment.sailorhat.state"
      },
      path_output_enabled: {
        title: "SignalK Path for 5V output enabled state",
        type: "string",
        default: "environment.sailorhat.5v_output"
      },
      path_watchdog_enabled: {
        title: "SignalK Path for watchdog enabled",
        type: "string",
        default: "environment.sailorhat.watchdog_enabled"
      },
      rate: {
        title: "Sample Rate (in seconds)",
        type: 'number',
        default: 30
      }
    }
  }


  function withDefaults(options) {
    const result = {};
    const props = plugin.schema.properties;
    Object.keys(props).forEach((key) => {
      const value = options ? options[key] : undefined;
      result[key] = (value === undefined || value === null || value === '') ? props[key].default : value;
    });
    return result;
  }

  // Issue a GET request to the daemon over the Unix socket and resolve with the parsed JSON body.
  function requestJson(socketPath, path, timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        activeRequests.delete(request);
        if (err) {
          reject(err);
        } else {
          resolve(value);
        }
      };

      const request = http.request({
        socketPath: socketPath,
        path: path,
        method: 'GET',
        headers: {
          'Host': 'localhost',              // The 'Host' header is required
        }
      }, (response) => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          data += chunk;
        });
        response.on('error', (error) => finish(error));
        response.on('end', () => {
          app.debug(`got ${path}: ${data}`);
          if (response.statusCode < 200 || response.statusCode >= 300) {
            finish(new Error(`HTTP ${response.statusCode} from ${path}`));
            return;
          }
          try {
            finish(null, JSON.parse(data));
          } catch (error) {
            finish(new Error(`invalid JSON from ${path}: ${error.message}`));
          }
        });
      });

      const timeoutHandle = setTimeout(() => {
        request.destroy(new Error(`request to ${path} timed out after ${timeoutMs} ms`));
      }, timeoutMs);

      request.on('error', (error) => finish(error));
      activeRequests.add(request);
      request.end();
    });
  }

  plugin.start = function(options) {
    // Make start() idempotent: never leave a previous poll loop running.
    plugin.stop();

    const config = withDefaults(options);
    const myGeneration = generation;
    const rate = Number(config.rate) > 0 ? Number(config.rate) : plugin.schema.properties.rate.default;
    const rateMs = rate * 1000;
    const timeoutMs = Math.min(MAX_REQUEST_TIMEOUT_MS, Math.max(MIN_REQUEST_TIMEOUT_MS, rateMs));
    const socketPath = config.default_socket;

    app.debug(`start: socket=${socketPath} rate=${rateMs} ms timeout=${timeoutMs} ms`);

    // notify server, once, of units metadata
    app.handleMessage(plugin.id, {
        updates: [{
            meta: [{
                    path: config.path_mcu_temp,
                    value: {
                        units: "K"
                    }
                },
                {
                    path: config.path_input_voltage,
                    value: {
                        units: "V"
                    }
                },
                {
                    path: config.path_input_amps,
                    value: {
                        units: "A"
                    }
                },
                {
                    path: config.path_caps_voltage,
                    value: {
                        units: "V"
                    }
                },
                {
                  path: config.path_shrpi_state,
                  value: {
                    description: "Sailor Hat power state"
                  }
                },
                {
                  path: config.path_output_enabled,
                  value: {
                    description: "Sailor Hat 5V output enabled"
                  }
                },
                {
                  path: config.path_watchdog_enabled,
                  value: {
                    description: "Sailor Hat watchdog enabled"
                  }
                },
            ]
        }]
    });

    // null = unknown, true = last poll succeeded, false = last poll failed
    let healthy = null;
    let lastErrorMessage = null;

    function reportSuccess() {
      if (healthy !== true) {
        healthy = true;
        lastErrorMessage = null;
        app.setPluginStatus(`Receiving data from ${socketPath}`);
      }
    }

    function reportFailure(error) {
      const message = `Unable to read Sailor Hat data from ${socketPath}: ${error.message}`;
      app.debug(message);
      if (healthy !== false || lastErrorMessage !== message) {
        healthy = false;
        lastErrorMessage = message;
        app.setPluginError(message);
        app.error(message);
      }
    }

    function publishValues(values) {
      // {"V_in": 11.912109375, "V_supercap": 8.793017578125, "I_in": 0.3515625, "T_mcu": 298.9921875}
      const { V_in, V_supercap, I_in, T_mcu } = values;
      app.handleMessage(plugin.id, {
        updates: [
          {
            values: [
              { path: config.path_input_voltage, value: Number(V_in) },
              { path: config.path_caps_voltage, value: Number(V_supercap) },
              { path: config.path_input_amps, value: Number(I_in) },
              { path: config.path_mcu_temp, value: Number(T_mcu) }
            ]
          }
        ]
      });
    }

    function publishState(stateData) {
      // {"state": "POWER_ON_5V_ON", "5v_output_enabled": true, "watchdog_enabled": true}
      const { state, "5v_output_enabled": outputEnabled, "watchdog_enabled": watchdogEnabled } = stateData;
      app.handleMessage(plugin.id, {
        updates: [
          {
            values: [
              { path: config.path_shrpi_state, value: state },
              { path: config.path_output_enabled, value: outputEnabled },
              { path: config.path_watchdog_enabled, value: watchdogEnabled }
            ]
          }
        ]
      });
    }

    let isUpdating = false;
    async function updateEnv() {
      if (isUpdating) {
        app.debug("updateEnv called while a previous update is still in progress, skipping run");
        return;
      }
      isUpdating = true;
      try {
        const [values, state] = await Promise.allSettled([
          requestJson(socketPath, '/values', timeoutMs),
          requestJson(socketPath, '/state', timeoutMs)
        ]);
        if (myGeneration !== generation) {
          return; // plugin was stopped or restarted while requests were in flight
        }
        if (values.status === 'fulfilled') {
          publishValues(values.value);
        }
        if (state.status === 'fulfilled') {
          publishState(state.value);
        }
        const failed = [values, state].find((r) => r.status === 'rejected');
        if (failed) {
          reportFailure(failed.reason);
        } else {
          reportSuccess();
        }
      } catch (error) {
        if (myGeneration === generation) {
          reportFailure(error);
        }
      } finally {
        isUpdating = false;
      }
    }

    timer = setInterval(updateEnv, rateMs);
    updateEnv();
  }

  plugin.stop = function() {
    generation++;
    if (timer) {
      app.debug("plugin stopping");
      clearInterval(timer);
      timer = null;
    }
    activeRequests.forEach((request) => request.destroy());
    activeRequests.clear();
  }

  return plugin;
}
