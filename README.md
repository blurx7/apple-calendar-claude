<img src="assets/icon.svg" width="96" alt="">

# Apple Calendar for Claude

Плагин для Claude: смотрите, создавайте, меняйте и удаляйте события iCloud Календаря прямо в разговоре. [English below](#english).

Неофициальный плагин, не связан с Apple и Anthropic.

## Установка

- **[Скачать для Windows](https://github.com/blurx7/apple-calendar-claude/releases/latest/download/apple-calendar-windows.zip)** (53 МБ)
- **[Скачать для Mac](https://github.com/blurx7/apple-calendar-claude/releases/latest/download/apple-calendar-mac.zip)** (39 МБ)

Распаковывать не нужно. Если пользуетесь Claude и на Windows, и на Mac, возьмите [файл для обеих систем](https://github.com/blurx7/apple-calendar-claude/releases/latest/download/apple-calendar-plugin.zip) (92 МБ).

Нужны Windows 10/11 (x64) или Mac с процессором Apple (M1 и новее), а также Cowork или Claude Code на компьютере. В обычном чате и на телефоне не работает. На Mac плагин пока никто не проверял: напишите в Issues, если попробовали.

1. В Claude откройте **Customize → Plugins → Add → Upload plugin** и выберите zip.
2. Подождите пару минут, пока плагин загрузится, и откройте **новый** чат в Cowork или Claude Code.
3. Спросите: «Что у меня сегодня в календаре?» В браузере откроется страница подключения.
4. Создайте пароль приложения на [account.apple.com](https://account.apple.com) и введите его на этой странице. Основной пароль Apple ID не подойдёт. Никогда не пишите пароли в чат.

Примеры запросов, хранение пароля и ограничения: [подробная инструкция](plugin/README.md).

## English

A Claude plugin to view, create, change and delete iCloud Calendar events by talking to Claude. Unofficial, not affiliated with Apple or Anthropic.

- **[Download for Windows](https://github.com/blurx7/apple-calendar-claude/releases/latest/download/apple-calendar-windows.zip)** (53 MB)
- **[Download for Mac](https://github.com/blurx7/apple-calendar-claude/releases/latest/download/apple-calendar-mac.zip)** (39 MB)

Do not unpack it. If you use Claude on both Windows and Mac, take [the file for both](https://github.com/blurx7/apple-calendar-claude/releases/latest/download/apple-calendar-plugin.zip) (92 MB).

You need Windows 10/11 (x64) or a Mac with Apple silicon (not tested yet), and Cowork or Claude Code on your computer. It does not work in regular chat or on phones.

1. In Claude open **Customize → Plugins → Add → Upload plugin** and choose the zip.
2. Wait a couple of minutes for it to load, then open a **new** chat in Cowork or Claude Code.
3. Ask: "What's on my calendar today?" A connection page opens in your browser.
4. Create an app-specific password at [account.apple.com](https://account.apple.com) and enter it on that page. Never type passwords in the chat.

Details: [user guide](plugin/README.md#english).

## Development

```
npm install
npm test
npm run typecheck
npm run build      # dist/apple-calendar-windows.zip, -mac.zip and -plugin.zip (both)
```

`src/calendar` knows only CalDAV and iCalendar. `src/credentials`, `src/connect` and `src/mcp` add password storage, the connection page and the tools. The server is compiled with Bun so that people need no Node.js.

Change the version in `package.json`, `plugin/.claude-plugin/plugin.json`, `mcpb/manifest.json` and `src/update.ts` together. Tag releases as `v1.2.3`: the plugin compares its version with the latest tag.

## License

[MIT](LICENSE)
