# Apple Calendar for Claude

Manage your iCloud Calendar by talking to Claude: view, create, change and delete events. [Русская версия ниже](#русский).

Unofficial, not affiliated with Apple.

## Install

You need Windows 10/11 (x64) and Cowork or Claude Code on this computer. Node.js is not required. It does not work on a Mac.

1. In Claude open **Customize → Plugins → Add → Upload plugin** and choose the zip you downloaded.
2. Wait a couple of minutes: the plugin is large and Claude downloads it to your computer. Then open a **new** chat in Cowork or Claude Code and ask: "What's on my calendar today?"
3. A connection page opens in your browser. Create an app-specific password at [account.apple.com](https://account.apple.com) (Sign-In and Security → App-Specific Passwords) and enter it on that page with your Apple ID.

If Claude says the calendar is not connected or its tools are missing, and no page opened in the browser, the plugin is still loading. Wait, then open a new chat again. The same applies after every update.

Two-factor authentication is required. Never enter your main Apple ID password, and never type passwords in the chat.

## What you can ask

- "What's on this week?", "When am I meeting Anna?"
- "When do I have two free hours this week?"
- "Add dinner on Friday at 7 pm and remind me an hour before"
- "Add a doctor's appointment on Wednesday at 10, it takes 30 minutes to get there"
- "Move dinner to the Family calendar"
- "Move it to 8 pm", "Delete tomorrow's meeting"
- "From January, training is on Tuesdays at 7 pm" (earlier occurrences stay as they are)
- Commands: `today`, `week`, `add`

## Your password

It stays on your computer, protected by Windows (DPAPI), and is sent only to iCloud. Claude sees the events you ask about. An app-specific password also opens other iCloud data, so to disconnect, ask Claude to disconnect the calendar and then delete the password at account.apple.com.

## Updates

The plugin does not update itself. Claude tells you when a new version is out. Download the new zip from [the plugin page](https://github.com/blurx7/apple-calendar-claude), remove the old plugin in **Customize → Plugins** and upload the new one. You usually do not need to enter the password again.

To learn about new versions, the plugin contacts GitHub once per start. It sends nothing about you, your Apple ID or your events, but like any site GitHub sees your IP address.

## Limits

- Does not work in regular chat or on phones.
- Cannot invite attendees or add attachments. A series with attendees cannot be changed "from this one on".
- Shows iCloud calendars only, without Google or calendars subscribed from other services.
- Apple Reminders are not supported: Apple does not give other programs access to them on Windows. For tasks, use a service with an open API, such as Todoist or Google Tasks.
- The program is not signed, so Windows may warn about it or block it.

---

## Русский

Управляйте iCloud Календарём из разговора с Claude: смотрите, создавайте, меняйте и удаляйте события.

Неофициальный плагин, не связан с Apple.

### Установка

Нужны Windows 10/11 (x64), а также Cowork либо Claude Code на этом компьютере. Node.js и другие программы не нужны. На Mac не работает.

1. В Claude откройте **Customize → Plugins → Add → Upload plugin** и выберите скачанный zip.
2. Подождите пару минут: плагин большой, и Claude скачивает его на компьютер. Затем откройте **новый** чат в Cowork или Claude Code и спросите: «Что у меня сегодня в календаре?»
3. В браузере откроется страница подключения. Создайте на [account.apple.com](https://account.apple.com) пароль приложения («Вход и безопасность» → «Пароли приложений») и введите его на этой странице вместе с Apple ID.

Если Claude отвечает, что календарь не подключён или его инструментов нет, а страница в браузере не открылась, плагин ещё загружается. Подождите и снова откройте новый чат. То же после каждого обновления.

Нужна двухфакторная аутентификация Apple. Основной пароль Apple ID вводить нельзя, и пароли никогда не нужно писать в чат.

### Что можно попросить

- «Что у меня на неделе?», «Когда я встречаюсь с Анной?»
- «Когда на неделе есть два свободных часа?»
- «Добавь ужин в пятницу в 19:00, напомни за час»
- «Добавь приём у врача в среду в 10:00, ехать 30 минут»
- «Перенеси ужин в календарь “Семья”»
- «Перенеси его на 20:00», «Удали завтрашнюю встречу»
- «С января тренировка по вторникам в 19:00» (раньше идущие повторы не изменятся)
- Команды: `today`, `week`, `add`

### Где хранится пароль

Только на вашем компьютере, под защитой Windows (DPAPI). Плагин отправляет его только в iCloud, автор плагина его не получает. События, о которых вы спрашиваете, видит Claude.

Пароль приложения даёт доступ не только к календарю, но и к другим данным iCloud. Чтобы отключиться, попросите Claude отключить календарь, а затем удалите пароль на account.apple.com.

### Обновления

Сам плагин не обновляется. Когда выходит новая версия, Claude скажет об этом. Скачайте новый zip [на странице плагина](https://github.com/blurx7/apple-calendar-claude), удалите старый плагин в **Customize → Plugins** и загрузите новый. Пароль обычно вводить заново не нужно.

Чтобы узнать о новой версии, плагин при запуске один раз обращается к GitHub. О вас, вашем Apple ID и событиях он ничего не передаёт, но GitHub, как любой сайт, видит ваш IP-адрес.

### Ограничения

- Не работает в обычном чате и на телефоне.
- Нельзя приглашать участников и добавлять вложения. Серию с участниками нельзя изменить «с этого раза и дальше».
- Видны только календари iCloud, без Google и подписок из других сервисов.
- Напоминания Apple (Reminders) не поддерживаются: Apple не даёт другим программам доступ к ним на Windows. Для задач возьмите сервис с открытым API, например Todoist или Google Tasks.
- Программа не подписана: Windows может показать предупреждение или заблокировать её.
