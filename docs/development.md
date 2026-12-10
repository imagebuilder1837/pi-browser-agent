# Development

Use Node.js to install dependencies and build the extension from the repository root:

```sh
npm ci
npm run build
```

In `edge://extensions`, enable **Developer mode** and load `dist/` with **Load unpacked**. When building under WSL, use a copy of `dist/` accessible to Windows Edge.
