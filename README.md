## Command Line Parameters

| Parameter         | Description                                          | Example Usage                          |
|-------------------|------------------------------------------------------|----------------------------------------|
| `browsertype`     | Specifies the browser type.                          | `--browsertype=desktop`               |
| `headless`        | Runs tests in headless mode.                         | `--headless=false`                    |
| `browserLocation` | Sets a custom browser location.                      | `--browserLocation="C:/Browser/start.exe"` |
| `login`           | Sets the login.                                      | `--login=example@email.com`           |
| `password`        | Sets the password.                                   | `--password=PASSWORD`                 |
| `url`             | Sets the host link.                                  | `--url=https://google.com`            |
| `ddhost`          | Specifies the Datadog host link (exclude 'http://'). | `--ddhost=api.datadoghq.eu`           |
| `ddkey`           | Provides the Datadog API key.                        | `--ddkey=<Your_Datadog_API_Key>`      |
| `ciurl`           | Sets the CI run URL.                                 | `--ciurl="YOUR_CI_URL"`               |
| `teamswebhook`    | Sets the Teams webhook URL.                          | `--teamswebhook="YOUR_WEBHOOK_URL"`   |
| `slackwebhook`    | Sets the Slack webhook URL.                          | `--slackwebhook="YOUR_WEBHOOK_URL"`   |
| `influxurl`       | Sets the InfluxDB URL (required for V1 and V2).       | `--influxurl=http://YOUR_IP:8086/`    |
| `influxToken`     | InfluxV2 specific. Sets the InfluxDB token.          | `--influxToken=YOUR_INFLUX_TOKEN`     |
| `influxorg`       | InfluxV2 specific. Sets the InfluxDB organization.   | `--influxorg=YOUR_ORG`                |
| `influxbucket`    | InfluxV2 specific. Sets the InfluxDB bucket.         | `--influxbucket=YOUR_BUCKET`          |
| `influxusername`  | InfluxV1 specific. Sets the InfluxDB username.       | `--influxusername=YOUR_USERNAME`      |
| `influxpassword`  | InfluxV1 specific. Sets the InfluxDB password.       | `--influxpassword=YOUR_PASSWORD`      |
| `influxdatabase`  | InfluxV1 specific. Sets the InfluxDB database.       | `--influxdatabase=YOUR_DATABASE`      |
| `configFile`      | Specifies a custom Lighthouse configuration file.    | `--configFile=path/to/config.json`    |
| `includetimestamp`| Adds timestamp to report file names (default false). | `--includetimestamp=true`             |
| `generatecsv`     | Generates CSV performance analysis report (default false). | `--generatecsv=true`              |
| `saveTraces`      | Saves each step's trace to `reports/traces/` for the DevTools Performance panel (default false). | `--saveTraces=true` |
| `jsProfiling`     | Names the slowest JavaScript functions in the "JavaScript hot spots" audit and in the issues for developers, with their original name and file if the page has source maps (default false; adds overhead, so compare metrics only between runs with the same setting). | `--jsProfiling=true` |

---

## Custom Configuration File

### `--configFile`

This parameter allows you to pass a custom JSON file to override the default Lighthouse configuration. The settings in the custom JSON file are merged with the existing configuration to provide a highly customizable and flexible testing setup.

#### Custom JSON Example (`customConfig.json`):
```json
{
  "settings": {
    "throttling": {
      "rttMs": 100,
      "throughputKbps": 15000,
      "cpuSlowdownMultiplier": 2
    },
    "formFactor": "mobile",
    "onlyCategories": [
      "performance",
      "custom-metrics"
    ],
    "screenEmulation": {
      "mobile": true,
      "width": 375,
      "height": 667,
      "deviceScaleFactor": 2,
      "disabled": false
    },
    "browserArgs": {
      "headless": [
        "--allow-no-sandbox-job",
        "--allow-sandbox-debugging",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-gpu-sandbox",
        "--display",
        "--ignore-certificate-errors",
        "--disable-storage-reset=true",
        "--disable-features=LocalNetworkAccessChecks"
      ],
      "headful": [
        "--allow-no-sandbox-job",
        "--allow-sandbox-debugging",
        "--no-sandbox",
        "--ignore-certificate-errors",
        "--disable-storage-reset=true",
        "--disable-features=LocalNetworkAccessChecks"
      ]
    }
  }
}
```

#### Desktop and mobile runs

`formFactor`, `screenEmulation` and `throttling` in the file replace the values of the `--browsertype` device profile. `customConfig.json` holds desktop values, so use it with `--browsertype=desktop` only. For `mobile`, `mobile3G`, `mobile4G` and `mobile4GSlow` use `customConfig.mobile.json`: it only sets the browser arguments, so the screen and network of the device profile apply.

#### Browser Arguments

The `browserArgs` section allows you to customize Puppeteer browser launch arguments. You can specify different arguments for headless and headful (headed) modes:

- **headless**: Arguments used when `--headless=true`
- **headful**: Arguments used when `--headless=false`

#### Category Filtering

The `onlyCategories` setting limits which Lighthouse categories appear in the report. You can include both built-in categories (`performance`, `accessibility`, `best-practices`, `seo`) and the framework's `custom-metrics` category ("Custom Metrics": issues for developers, TBT breakdown, waterfall, API timing, ...; called `server-side` before lh-pptr-framework 2.0, and that id still works).

Categories are automatically filtered by gather mode — for example, `custom-metrics` only supports `navigation` and `timespan` modes, so it is excluded from snapshot steps automatically.

Common browser arguments include:
- `--no-sandbox` - Disable the sandbox
- `--disable-gpu` - Disable GPU acceleration
- `--disable-storage-reset=true` - Prevent storage reset between tests
- `--ignore-certificate-errors` - Ignore SSL certificate errors
- `--allow-no-sandbox-job` - Allow job objects without sandbox
- `--display` - Specify display for headless Chrome on Linux

---

## Running Locally

### Steps:

1. Clone the repository:
   ```bash
   git clone https://github.com/iBombit/lighthouse_custom
   ```
2. Install Node.js.
3. In the repository directory, execute the following commands:
   ```bash
   npm install
   npx mocha --timeout 10000 ./test/huge.test.steps.js --browsertype=desktop --headless=false --url="https://demoqa.com/" --configFile=customConfig.json
   ```

---

## Running with Docker

The images are on Docker Hub (`ibombit/lighthouse-puppeteer-chrome`) and, identical, on GitHub Packages (`ghcr.io/ibombit/lighthouse-puppeteer-chrome`). Pulls from GitHub Packages don't count against Docker Hub's limits, which helps in CI. The tags are `<lighthouse version>-alpine`; `latest` is the current version.

### From Root User:

1. Clone the repository:
   ```bash
   git clone https://github.com/iBombit/lighthouse_custom
   ```
2. Verify that headless mode is enabled via the `--headless=true` flag.
3. In the repository directory, run the following command:
   ```bash
   docker run --rm -v "$PWD:$PWD" -w "$PWD" ibombit/lighthouse-puppeteer-chrome:13.9.1-alpine npx mocha --timeout 10000 ./test/huge.test.steps.js --browsertype=desktop --headless=true --url="https://demoqa.com/" --configFile=customConfig.json
   ```

### From Current User:

1. Clone the repository:
   ```bash
   git clone https://github.com/iBombit/lighthouse_custom
   ```
2. Verify that headless mode is enabled via the `--headless=true` flag.
3. In the repository directory, run the following command:
   ```bash
   docker run --rm -v "$PWD:$PWD" -w "$PWD" --user "$(id -u):$(id -g)" ibombit/lighthouse-puppeteer-chrome:13.9.1-alpine npx mocha --timeout 10000 ./test/huge.test.steps.js --browsertype=desktop --headless=true --url="https://demoqa.com/" --configFile=customConfig.json
   ```

---

## CI workflows

| Workflow | Runs on | What it does |
|----------|---------|--------------|
| `test_ui.yml` | pull requests to `main`; manually (spec, start URL and device profile as inputs) | Builds the test image from the pull request's `Dockerfile` and runs the mocha suites in it. The specs come from the `TEST_PATH` repository variable or secret; without it, `test/huge.test.steps.js` runs. Reports are uploaded as the `test-reports` artifact and the issues for developers are shown in the run summary |
| `docker_image.yml` | pull requests and pushes to `main` that change the `Dockerfile` or `package*.json`; manually | Builds and smoke-tests `ibombit/lighthouse-puppeteer-chrome:<lighthouse version>-alpine`. Only pushes to `main` publish it to Docker Hub (with provenance and SBOM), never over an existing tag, point `latest` to it, and then create the GitHub release `<package.json version>` |
| `docker_image_manual.yml` | manually | Rebuilds the images of the `docker/<version>` directories matching the input, optionally pushing them (overwrites tags, for the current version also `latest`) |
| `github_packages.yml` | after the two image workflows; manually (tags as input) | Copies the images just pushed to Docker Hub to GitHub Packages, unchanged (same digest), including `latest` |
| `codeql.yml` | pull requests, pushes to `main`, weekly | CodeQL security analysis of the code and of the workflows |
| `dependabot_auto_merge.yml` | Dependabot's pull requests to `main` | Lets GitHub merge them once the required checks have passed; failing ones stay open |
| `lighthouse_release.yml` | Mondays; manually | Looks for a new [Lighthouse release](https://github.com/GoogleChrome/lighthouse/releases) and opens the pull request for it: `package*.json`, `docker/v<version>/` and the image tag in this README. Once that is merged, `docker_image.yml` publishes the image and the GitHub release |

Dependabot (`.github/dependabot.yml`) keeps the pinned actions of `main` and `framework`, the base images and the
framework's dev dependencies up to date. Actions are pinned to commit SHAs, and every job runs with a read-only
token unless it needs more.

Updates are proposed a week after their release and merged automatically once their checks have passed. This needs
"Allow auto-merge" in the repository settings and rulesets that require the checks on `main` and `framework`.

The pull requests for new Lighthouse versions are merged automatically too if there is a `RELEASE_TOKEN` secret: a
[fine-grained token](https://github.com/settings/personal-access-tokens/new) for this repository with read and write
access to "Contents" and "Pull requests". Without it, select "Approve workflows to run" in the pull request and merge it
once the checks have passed. GitHub starts no other workflows for what a workflow does with its own token.
