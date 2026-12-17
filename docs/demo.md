# MayPlane demo

[English README](../README.md) · [Русский README](../README.ru.md) · [Installation](self-hosting.md)

The demo follows **Checkout API**, a service in the fictional **Orbit Store** project.

## Watch the demo

[Full walkthrough · 40 seconds](media/mayplane-demo.mp4?raw=true) · [Vertical short · 16 seconds](media/mayplane-short.mp4?raw=true) · [Watch on the website](https://mayplane.com/demo/)

The full walkthrough follows a sample Checkout API returning HTTP 503: inspect the server and service dashboards, read the Docker Compose logs, and see what Codex suggests checking next. The vertical short focuses on the connection-pool bottleneck. Both have English narration and on-screen captions.

[![Demo chat showing Codex's explanation of the Checkout API's 503 responses](media/agent-diagnosis.webp)](media/mayplane-demo.mp4?raw=true)

## Install and start locally

Follow the [quick start](../README.md#quick-start) to install and launch MayPlane.

![Animation showing npm dependency installation, owner setup, build, and startup, followed by the empty MayPlane workspace](media/quick-start.gif)

## Screenshots

The overview combines three Playwright captures of the MayPlane interface using Orbit Store demo data.

[![Agent chat, custom service dashboard, and server monitoring](media/workspace-overview.webp)](media/workspace-overview.webp)

| Screen | What you can see |
| --- | --- |
| [Servers and computers](media/machines.webp) | SSH and connector machines, with CPU, memory, and disk usage at a glance. |
| [Server monitoring](media/workspace-server-monitoring.webp) | Resource and network charts for the Edge West demo server. |
| [Services](media/services.webp) | Demo services discovered from Docker, Compose, and systemd. |
| [Custom service dashboard](media/workspace-service-dashboard.webp) | A per-service HTML/CSS layout with a live queue meter, CPU, thresholds, and a runbook. [Guide and example](services.md). |
| [Custom dashboard on mobile](media/mobile-custom-service.webp) | The same service layout adapts to a phone while keeping its queue, CPU and runbook accessible. |
| [Docker logs](media/docker-logs.webp) | Recent checkout logs from a Compose component, including HTTP 503s. |
| [Agent and model picker](media/agent-model.webp) | Codex, OpenCode, and Claude Code in the new chat dialog, with the selected agent’s available models. |
| [Agent chat](media/workspace-agent-chat.webp) | A sample Codex chat with diagnosis, message editing, approval settings, and account limits. |
| [Action approval](media/workspace-agent-approval.webp) | A command request with its working directory and the choices supplied by Codex. |
| [Mobile workspace](media/mobile-service.webp) | The same service card and its navigation on a phone. |
