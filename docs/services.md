# Service cards and custom dashboards

[Русский](services.ru.md) · [English README](../README.md) · [Русское руководство](workspace-guide.ru.md) · [Demo](demo.md)

Open **Services → Add service**. Use **Discover on server** to find a Docker container, Docker Compose component, or systemd unit, or create a card manually. Link the service to its project folder, add related components, and set an HTTP readiness check if the app exposes one. Open **Logs** to inspect and filter output for an individual component. The service’s chat opens in its linked workspace when available.


## Create and edit cards in chat

Mention a service card with **@** in an agent chat to edit it. For example, “Connect the logs from omega-server.service to @Quantom VPN.” The chat keeps the selected card while you clarify the server or unit. Review the proposal and choose **Apply to the card**. Source, project, directory, and HTTP check changes can be applied on their own.

Mention a server with **@** to ask the agent to create a card there. Use `/services` to open service card mode, propose multiple cards, or move an existing card. Name the origin and destination when moving a card. Review the machine, sources, and directory before saving.

MayPlane verifies new monitoring sources using the saved connection for the service machine and fills in the discovered working directory when available. **Edit card in chat** on the service page also selects the card.


## Design a dashboard for one service

From the service card, open **New chat** or a linked chat and ask the agent to customize the card. Start with a concrete request such as:

> Customize the Checkout API card. Show queue depth and container CPU side by side, flag a backlog above 10 requests, and include a link to the runbook. Keep the existing service and its runtime unchanged.

Review the preview and apply the draft. A card can combine typed fields, named sections, thresholds, and live metrics with a responsive HTML/CSS layout. Each service can have its own layout. The custom layout runs in an isolated frame with scripting and automatic network requests disabled. Built-in status and log views remain available.

## Store editable values

Open **Interactive fields → Add field** in the service overview. Choose **Text field** for notes, JSON, or configuration, and **Secret field** for passwords and tokens. You can rename, replace, clear, or delete a field. Secret fields display asterisks until you choose **Show**. They hide again after 30 seconds or when you switch away from the tab.

MayPlane encrypts saved values with the panel key. The agent can propose empty fields, and you enter their values directly in the card. Each request to save a field can contain up to 1 MB, including JSON. A card can contain any number of fields within the available storage.

To let the agent use saved values, open the chat tools menu and choose **Share service fields**. Select the service and the fields, choose **Attach to next message**, and send your request. The panel attaches those values only to that prompt and shows their field names in the message. The agent's native history and the model provider can retain the values after the turn. Custom HTML has no access to them.

## Try the Checkout API example

- [Customization draft](../examples/service-card/checkout.json) includes a responsive layout, a queue meter, a threshold, a runbook link, and runtime CPU.
- [Example metrics response](../examples/service-card/metrics.json) supplies the JSON shape for the queue. Serve it at the **loopback address on the service machine** configured by `metricsUrl`, or adapt the URL and bind path to your existing metrics endpoint.
- Paste the example into the service chat as reference and ask the agent to return it as a `mayplane-service-config` draft. Review the endpoint, thresholds, and preview before applying it.

To serve the sample JSON locally, run this from a checkout on the demo service machine:

```sh
python3 -m http.server 8080 --bind 127.0.0.1 --directory examples/service-card
```

Use `data-mayplane-service` for service attributes, `data-mayplane-field` plus `data-mayplane-section` for fields inside sections, and `data-mayplane-metric` for monitored values. The example uses `queue.waiting` from JSON and `runtime:cpuCores` from the monitored runtime. A metric with its own URL uses a binding key of `url#path`. Metrics expose the current threshold state as `data-tone`. JSON and runtime values are available for the panel host and SSH machines. Connected computers support custom layouts, fields, and sections.

## Service pages

Choose **Service page** in the card editor and optionally set the button label. The button opens a separate tab.

- **External link** opens an existing HTTP(S) interface.
- **Private page over SSH** uses the card's SSH machine. Set the HTTP port on `127.0.0.1` and the initial path. Save the settings, then use **Check connection** in the editor to see the HTTP status or an SSH or forwarding error. The application handles its own login.
- **MayPlane page** displays the card's description, status, links, fields, metrics, design, and notes.

Chat can propose a page with the card draft. Review the settings before saving. For Quiet Helper, choose its SSH machine, port `8787`, initial path `/api/v1/admin/`, and label **Открыть админку**. Private pages require an HTTPS proxy with a dedicated wildcard DNS zone. [HTTPS proxy setup](self-hosting.ru.md#https-для-приватных-страниц-сервисов)
