# Reruno dashboard demo

A responsive React dashboard prototype for the Reruno flaky-test detection product.

## Run locally

```sh
npm install
npm run dev
```

Open the local URL printed by Vite. Choose **Continue with GitHub** or **Explore the dashboard** to enter the demo.

## Demo sign-in

- Demo GitHub profile: `rishu162006s`
- Password: not required. This prototype simulates GitHub sign-in; real GitHub OAuth is not connected.

The demo contains four sample repositories, flaky and fixed test examples, quota and CI metrics, and sample JUnit XML downloads. Select **Repositories** to inspect repository health, or **CI reports** to download generated XML files. Demo sign-in persists in local storage; use the profile button in the sidebar to sign out.

All data and actions are local demo behavior; no GitHub account or backend services are contacted.
