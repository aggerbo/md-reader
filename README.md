# MD Reader

A small native-feeling Markdown reader/editor built with Electron and Milkdown.

## Features

- Open local Markdown files
- Drag-and-drop into the window or onto the Dock icon to open files
- Multiple open files in a resizable left sidebar
- Pin files to the top of the sidebar
- Collapsible `Previously Opened` section with live count
- Inline Markdown editing via Milkdown
- System theme support
- Session restore for unsaved work
- Floating `Copy for Basecamp` action that copies Trix-friendly HTML to the clipboard
- Keyboard shortcuts and native app menu for common actions

## Run

```bash
npm install
npm start
```

`npm start` builds the bundled renderer automatically before launching the Electron development binary.

Important: when you run the app this way, macOS will show it as `Electron` in the Dock. That is expected for development mode.

## Build A Real App

To get a proper installed app named `MD Reader` in the Dock, build the packaged macOS app:

```bash
npm install
npm run dist:mac
```

This creates:

- `dist/mac-arm64/MD Reader.app`
- `dist/MD Reader-0.1.0-arm64.dmg`

Use the packaged `.app` or `.dmg` if you want the Dock/app name to be `MD Reader` instead of `Electron`.

## Share With Another Tester

Another person can clone and run it locally with:

```bash
git clone https://github.com/aggerbo/md-reader.git
cd md-reader
npm install
npm start
```

Or build the installable macOS app with:

```bash
npm run dist:mac
```
