# Jellyfin Optimizer

Jellyfin Optimizer is a small FFmpeg service for shrinking your Jellyfin library

It runs on Windows, Linux, Docker, and ZimaOS (not as tested).

![Jellyfin Optimizer](./images/interface.png)


## Before you start

Create an API key in **Jellyfin Dashboard → API Keys → +**.

The optimizer also needs read and write access to your media. It creates the converted file beside the original, so a read-only mount will not work.

**The media paths must match.** If Jellyfin reports a movie at `/media/Movies/Film.mkv`, the optimizer must be able to open that exact path. This matters most when one or both apps run in Docker.

## Docker

Docker is the easiest option when Jellyfin already runs in a container.

1. Open [`compose.yaml`](compose.yaml). Change the media volume so its destination matches the path used inside Jellyfin:

   ```yaml
   volumes:
     - /srv/media:/media
   ```

   Add another line for each media root. Both containers must use the same destination, such as `/media` in the example above.

2. Build and start the optimizer:

   ```bash
   docker compose up -d --build
   ```

3. Open <http://localhost:8099> and enter:

   - **Jellyfin URL:** `http://host.docker.internal:8096` if Jellyfin publishes port 8096 on the host.
   - **Jellyfin URL:** `http://jellyfin:8096` if both containers share a network and the Jellyfin container is named `jellyfin`.
   - **FFmpeg path:** `/usr/bin/ffmpeg`.

Save the connection, assign presets to your libraries, save again, and run a scan.

Settings and queue data live in the `optimizer-data` volume. The container runs as UID/GID 1000, so that user must be able to write to the media folders. If your storage uses another owner, grant group access or set a matching numeric user for the container.

CPU encoding works out of the box. Hardware encoding needs the correct GPU device, driver, and container runtime on the host.

The supplied Compose file exposes the UI only at `127.0.0.1:8099`. The UI has no login, so do not expose it to the internet without an authenticated reverse proxy.

## ZimaOS

The web UI works on ZimaOS. There is no published container image yet, so first copy or clone this project onto the ZimaOS machine. From an SSH session, open the project directory and build it:

```bash
docker build -t jellyfin-optimizer:local .
```

Then start the container. Replace the example IP and media path with your own:

```bash
docker run -d \
  --name jellyfin-optimizer \
  --restart unless-stopped \
  --add-host host.docker.internal:host-gateway \
  -p 8099:8099 \
  -e OPTIMIZER_ALLOWED_HOSTS=zimaos.local,192.168.1.50 \
  -v jellyfin-optimizer-data:/data \
  -v /DATA/Media:/media \
  jellyfin-optimizer:local
```

Open `http://zimaos.local:8099` or use the machine's IP address. Set the Jellyfin URL to `http://host.docker.internal:8096` if Jellyfin publishes that port. You can also put both containers on the same Docker network and use the Jellyfin container name.

ZimaOS can manage the local image through **Install a customized app**. A one-click install on another machine will need a published image first.

Keep port 8099 on your trusted local network. Add every hostname or IP used to open the UI to `OPTIMIZER_ALLOWED_HOSTS`.

## Run directly with Node.js

There are no npm packages to install. You need Node.js 22 or newer, FFmpeg, and FFprobe.

On Linux, check that all three commands are available:

```bash
node --version
ffmpeg -version
ffprobe -version
```

Start the app from the project directory:

```bash
node server.js
```

Open <http://localhost:8099>. A local Jellyfin server normally uses `http://localhost:8096`; the FFmpeg setting can be `ffmpeg` or `/usr/bin/ffmpeg`.

If Jellyfin runs in Docker but the optimizer runs on the host, use the host path as the container destination too:

```yaml
volumes:
  - /srv/media:/srv/media
```

A mapping such as `/srv/media:/media` makes Jellyfin report `/media`, which the host-installed optimizer usually cannot open.

### Windows notes

Run `node server.js`, then open <http://localhost:8099>. The app automatically checks `C:\Program Files\Jellyfin\Server\ffmpeg.exe`, with FFprobe expected in the same folder. You can choose a different FFmpeg path in Settings.

Run `install-startup.bat` if you want the optimizer to start when you sign in. Keep the project folder private because `config.json` contains your Jellyfin API key.

### Run at startup on Linux with systemd
<details>
<summary>here</summary>

Install the project in a permanent location such as `/opt/jellyfin-optimizer`. Make sure the service account can write to `/var/lib/jellyfin-optimizer` and the selected media folders.

Create `/etc/systemd/system/jellyfin-optimizer.service`:

```ini
[Unit]
Description=Jellyfin Optimizer
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=jellyfin-optimizer
Group=jellyfin-optimizer
WorkingDirectory=/opt/jellyfin-optimizer
Environment=OPTIMIZER_DATA_DIR=/var/lib/jellyfin-optimizer
ExecStart=/usr/bin/node /opt/jellyfin-optimizer/server.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Enable the service:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now jellyfin-optimizer
sudo systemctl status jellyfin-optimizer
```

</details>

## How files are replaced

Each conversion is written to a temporary file beside the original. The optimizer checks its duration and audio-track count before deciding whether to keep it.

The converted file replaces the original when it reaches **Min savings %**. If **Keep codec/container fixes below min savings** is enabled, a verified conversion is also kept when the original codec, container, or channel layout did not match the preset.

The original moves to `.optimizer-trash` in the same folder. It is deleted after **Trash days**, and Jellyfin is notified when the replacement is complete.

## Environment variables

| Variable | Default | Use |
| --- | --- | --- |
| `OPTIMIZER_HOST` | `127.0.0.1` | Address the server listens on. The Docker image changes this to `0.0.0.0` inside the container. |
| `OPTIMIZER_DATA_DIR` | Project directory | Folder containing `config.json` and `state.json`. |
| `OPTIMIZER_ALLOWED_HOSTS` | Empty | Extra comma-separated hostnames or IPs allowed to open the UI. |

## Known limits

- GPU encoders are faster but can produce larger files than `libx265` at the same quality.
- MP4 cannot store bitmap subtitles such as PGS. Use MKV for those files.
- Dolby Vision metadata is not preserved.
- The web UI has no built-in login.
- The queue can run up to eight jobs at once.

## Tests

```bash
node --test
```

## Disclaimer
The web ui for this app was designed by codex, if there are any issues let me know and i'll try my best to fix them in a reasonable time frame.
