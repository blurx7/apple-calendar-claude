# Apple Calendar for Claude

Управляйте iCloud Календарём из разговора с Claude: смотрите, создавайте, меняйте и удаляйте события. [English below](#english).

Неофициальный плагин, не связан с Apple.

## Установка

Нужны Windows 10/11 (x64) или Mac с процессором Apple (M1 и новее), а также Cowork либо Claude Code на этом компьютере. Node.js и другие программы не нужны.

1. В Claude откройте **Customize → Plugins → Add → Upload plugin** и выберите `apple-calendar-plugin.zip`.
2. Подождите пару минут: плагин большой, и Claude скачивает его на компьютер. Затем откройте **новый** чат в Cowork или Claude Code и спросите: «Что у меня сегодня в календаре?»
3. В браузере откроется страница подключения. Создайте на [account.apple.com](https://account.apple.com) пароль приложения («Вход и безопасность» → «Пароли приложений») и введите его на этой странице вместе с Apple ID.

Если Claude отвечает, что календарь не подключён или его инструментов нет, а страница в браузере не открылась, плагин ещё загружается. Подождите и снова откройте новый чат. То же после каждого обновления.

Нужна двухфакторная аутентификация Apple. Основной пароль Apple ID вводить нельзя, и пароли никогда не нужно писать в чат.

## Что можно попросить

- «Что у меня на неделе?», «Когда я встречаюсь с Анной?»
- «Добавь ужин в пятницу в 19:00, напомни за час»
- «Добавь приём у врача в среду в 10:00, ехать 30 минут»
- «Перенеси ужин в календарь “Семья”»
- «Перенеси его на 20:00», «Удали завтрашнюю встречу»
- Команды: `today`, `week`, `add`

## Где хранится пароль

Только на вашем компьютере, под защитой Windows (DPAPI) или macOS (Keychain). Плагин отправляет его только в iCloud, автор плагина его не получает. События, о которых вы спрашиваете, видит Claude.

Пароль приложения даёт доступ не только к календарю, но и к другим данным iCloud. Чтобы отключиться, попросите Claude отключить календарь, а затем удалите пароль на account.apple.com.

## Ограничения

- Не работает в обычном чате и на телефоне.
- Нельзя приглашать участников, добавлять вложения и менять «это и все следующие» повторы.
- Видны только календари iCloud, без Google и подписок из других сервисов.
- Программа не подписана: Windows или macOS могут показать предупреждение или заблокировать её. На macOS плагин пока не проверен.

---

## English

Manage your iCloud Calendar by talking to Claude: view, create, change and delete events. Unofficial, not affiliated with Apple.

### Install

You need Windows 10/11 (x64) or a Mac with Apple silicon (M1 or later), and Cowork or Claude Code on this computer. Node.js is not required.

1. In Claude open **Customize → Plugins → Add → Upload plugin** and choose `apple-calendar-plugin.zip`.
2. Wait a couple of minutes: the plugin is large and Claude downloads it to your computer. Then open a **new** chat in Cowork or Claude Code and ask: "What's on my calendar today?"
3. A connection page opens in your browser. Create an app-specific password at [account.apple.com](https://account.apple.com) (Sign-In and Security → App-Specific Passwords) and enter it on that page with your Apple ID.

If Claude says the calendar is not connected or its tools are missing, and no page opened in the browser, the plugin is still loading. Wait, then open a new chat again. The same applies after every update.

Two-factor authentication is required. Never enter your main Apple ID password, and never type passwords in the chat.

### Your password

It stays on your computer, protected by Windows (DPAPI) or macOS (Keychain), and is sent only to iCloud. Claude sees the events you ask about. An app-specific password also opens other iCloud data, so to disconnect, ask Claude to disconnect the calendar and then delete the password at account.apple.com.

### Limits

- Does not work in regular chat or on phones.
- Cannot invite attendees, add attachments or change "this and all following" occurrences.
- Shows iCloud calendars only.
- The program is not signed, so Windows or macOS may warn about it or block it. macOS has not been tested yet.
