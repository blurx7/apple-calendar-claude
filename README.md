<img src="assets/icon.svg" width="96" alt="">

# Apple Calendar for Claude

**English** | [Русский](README.ru.md)

A Claude plugin to view, create, change and delete iCloud Calendar events by talking to Claude.

Unofficial, not affiliated with Apple or Anthropic.

## Install

**[Download the plugin](https://github.com/blurx7/apple-calendar-claude/releases/latest/download/apple-calendar-plugin.zip)** (92 MB)

One file for Windows and Mac, do not unpack it.

You need Windows 10/11 (x64) or a Mac with Apple silicon (M1 or later), and Cowork or Claude Code on your computer. It does not work in regular chat or on phones. Nobody has tested it on a Mac yet: if you try it, please tell us in Issues.

1. In Claude open **Customize → Plugins → Add → Upload plugin** and choose the zip.
2. Wait a couple of minutes for it to load, then open a **new** chat in Cowork or Claude Code.
3. Ask: "What's on my calendar today?" A connection page opens in your browser.
4. Create an app-specific password at [account.apple.com](https://account.apple.com) and enter it on that page. Your main Apple ID password will not work. Never type passwords in the chat.

Example requests, password storage and limits: [user guide](plugin/README.md).

## Development

```
npm install
npm test
npm run typecheck
npm run build      # dist/apple-calendar-plugin.zip
```

`src/calendar` knows only CalDAV and iCalendar. `src/credentials`, `src/connect` and `src/mcp` add password storage, the connection page and the tools. The server is compiled with Bun so that people need no Node.js.

Change the version in `package.json`, `plugin/.claude-plugin/plugin.json`, `mcpb/manifest.json` and `src/update.ts` together. Tag releases as `v1.2.3`: the plugin compares its version with the latest tag.

## License

[MIT](LICENSE)
