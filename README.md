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

`npm start` builds the bundled renderer automatically before launching Electron.
