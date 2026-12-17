# Orbit Status

Orbit Status is a small, dependency-free demonstration dashboard used as a disposable repository for the Mothership Code Buildathon recording.

It is a fictional infrastructure service-status page: the services, metrics, timestamps, and activity entries are demonstration data only. No live systems, APIs, analytics, external fonts, CDNs, or remote images are connected.

## Run locally

Open `index.html` in a browser, or serve the directory with any static file server.

The verification command is:

```bash
node scripts/verify.mjs
```

The baseline intentionally does not include the overall service-status badge in the dashboard header. The task in `PLAN.md` describes the improvement to implement during the demonstration.
