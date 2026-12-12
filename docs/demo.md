# MayPlane demo

[English README](../README.md) · [Русский README](../README.ru.md) · [Installation](self-hosting.md)

The demo follows **Checkout API**, a service in the fictional **Orbit Store** project.

## Watch the walkthrough

[Desktop walkthrough (MP4)](https://github.com/develop-mdv/MayPlane/releases/download/v0.2.0/mayplane-walkthrough-voiced-en.mp4) · [Mobile clip (MP4)](https://github.com/develop-mdv/MayPlane/releases/download/v0.2.0/mayplane-mobile-voiced-en.mp4)

The walkthrough follows an HTTP 503 from the server’s resource charts to a Docker Compose service’s logs. In the linked project, an agent summarizes the connection pool timeouts and suggests a read-only follow-up. The desktop walkthrough also shows the custom Checkout API dashboard.

[![Demo chat showing Codex's explanation of the Checkout API's 503 responses](media/agent-diagnosis.webp)](https://github.com/develop-mdv/MayPlane/releases/download/v0.2.0/mayplane-walkthrough-voiced-en.mp4)

[Desktop subtitles (WebVTT)](https://github.com/develop-mdv/MayPlane/releases/download/v0.2.0/mayplane-walkthrough-voiced-en.vtt) · [Mobile subtitles (WebVTT)](https://github.com/develop-mdv/MayPlane/releases/download/v0.2.0/mayplane-mobile-voiced-en.vtt)

## Install and start locally

Follow the [quick start](../README.md#quick-start) to install and launch MayPlane.

![Animation showing npm dependency installation, owner setup, build, and startup, followed by the empty MayPlane workspace](media/quick-start.gif)

## Screenshots

| Screen | What you can see |
| --- | --- |
| [Servers and computers](media/machines.webp) | SSH and connector machines, with CPU, memory, and disk usage at a glance. |
| [Server monitoring](media/server-overview.webp) | Resource and network charts for the Edge West demo server. |
| [Services](media/services.webp) | Demo services discovered from Docker, Compose, and systemd. |
| [Custom service dashboard](media/custom-service.webp) | A per-service HTML/CSS layout with a live queue meter, CPU, thresholds, and a runbook. [Guide and example](services.md). |
| [Custom dashboard on mobile](media/mobile-custom-service.webp) | The same service layout adapts to a phone while keeping its queue, CPU and runbook accessible. |
| [Docker logs](media/docker-logs.webp) | Recent checkout logs from a Compose component, including HTTP 503s. |
| [Agent and model picker](media/agent-model.webp) | Codex, OpenCode, and Claude Code in the new chat dialog, with the selected agent’s available models. |
| [Agent diagnosis](media/agent-diagnosis.webp) | A sample chat summarizing the error, evidence, and a suggested next check. |
| [Mobile workspace](media/mobile-service.webp) | The same service card and its navigation on a phone. |
