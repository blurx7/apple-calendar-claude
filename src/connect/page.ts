export type Lang = "ru" | "en";
export interface PageState {
  token: string;
  nonce: string;
  appleId?: string;
  error?: "auth" | "network" | "format" | "storage";
  done?: boolean;
  closed?: "expired" | "forbidden";
}

const TEXT = {
  ru: {
    title: "Подключение iCloud Календаря",
    warning: "Это страница плагина, а не Apple. Не вводите основной пароль Apple ID.",
    step1: "Создайте пароль приложения",
    how: "На сайте Apple откройте «Вход и безопасность» → «Пароли приложений». Нужна двухфакторная аутентификация.",
    open: "Открыть account.apple.com",
    step2: "Введите данные здесь",
    appleId: "Apple ID (почта)",
    password: "Пароль приложения",
    submit: "Подключить",
    privacy: "Данные хранятся только на этом компьютере в защищённом виде и отправляются только в iCloud.",
    auth: "iCloud не принял эти данные. Проверьте Apple ID и создайте новый пароль приложения, если старый отозван.",
    network: "iCloud не отвечает. Проверьте интернет и попробуйте ещё раз.",
    format: "Это не похоже на пароль приложения. Он состоит из 16 букв: xxxx-xxxx-xxxx-xxxx. Введённое никуда не отправлено.",
    storage: "Вход проверен, но сохранить пароль на компьютере не удалось. Попробуйте ещё раз.",
    doneTitle: "Календарь подключён",
    done: "Вернитесь в Claude и повторите вопрос. Эту вкладку можно закрыть.",
    expired: "Ссылка устарела. Вернитесь в Claude и попросите подключить календарь ещё раз.",
    forbidden: "Эта ссылка не подходит. Откройте страницу подключения из Claude.",
  },
  en: {
    title: "Connect iCloud Calendar",
    warning: "This page belongs to the plugin, not to Apple. Do not enter your main Apple ID password.",
    step1: "Create an app-specific password",
    how: "On Apple's site open Sign-In and Security → App-Specific Passwords. Two-factor authentication is required.",
    open: "Open account.apple.com",
    step2: "Enter your details here",
    appleId: "Apple ID (email)",
    password: "App-specific password",
    submit: "Connect",
    privacy: "Your details are kept protected on this computer only and are sent only to iCloud.",
    auth: "iCloud did not accept these details. Check the Apple ID, and create a new app-specific password if the old one was revoked.",
    network: "iCloud is not responding. Check your internet connection and try again.",
    format: "This does not look like an app-specific password. It has 16 letters: xxxx-xxxx-xxxx-xxxx. Nothing was sent.",
    storage: "The sign-in works, but the password could not be saved on this computer. Try again.",
    doneTitle: "Calendar connected",
    done: "Return to Claude and repeat your question. You can close this tab.",
    expired: "This link has expired. Return to Claude and ask to connect the calendar again.",
    forbidden: "This link is not valid. Open the connection page from Claude.",
  },
} as const;

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const CSS = `
:root{color-scheme:light dark;--bg:#f3f1ec;--card:#fffefb;--ink:#23211d;--soft:#67625a;--line:#8f897e;--accent:#1f5f4a;--on:#fff;--warn:#fbe9c6;--warn-ink:#553a05;--bad:#a32618}
@media(prefers-color-scheme:dark){:root{--bg:#1b1a18;--card:#262421;--ink:#f0ede6;--soft:#b4aea3;--line:#7d776d;--accent:#8fd3b8;--on:#10261e;--warn:#46360f;--warn-ink:#fbe3ad;--bad:#ffa494}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,"Segoe UI",sans-serif}
main{max-width:33rem;margin:6vh auto;padding:2rem;background:var(--card);border-radius:14px}
h1{font-size:1.5rem;line-height:1.25;margin:0 0 1rem}h2{font-size:1.05rem;margin:1.75rem 0 .35rem}p{margin:.35rem 0}
.warning{background:var(--warn);color:var(--warn-ink);padding:.75rem 1rem;border-radius:8px;font-weight:600}
.error{color:var(--bad);font-weight:600;margin-top:1rem}.soft{color:var(--soft);font-size:.925rem}
label{display:block;margin:.9rem 0 .25rem}input{width:100%;padding:.65rem .75rem;font:inherit;color:inherit;background:transparent;border:1px solid var(--line);border-radius:8px}
a{color:var(--accent)}button{margin:1.25rem 0 .75rem;padding:.7rem 1.4rem;font:inherit;font-weight:600;border:0;border-radius:8px;background:var(--accent);color:var(--on);cursor:pointer}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
@media(max-width:36rem){main{margin:0;min-height:100vh;border-radius:0;padding:1.25rem}button{width:100%}}`;

export function renderPage(lang: Lang, state: PageState): string {
  const t = TEXT[lang];
  const content = state.closed ? `<h1>${t.title}</h1><p>${t[state.closed]}</p>`
    : state.done ? `<h1>${t.doneTitle}</h1><p>${t.done}</p>`
    : `<h1>${t.title}</h1>
<p class="warning">${t.warning}</p>
<h2>1. ${t.step1}</h2><p>${t.how}</p>
<p><a href="https://account.apple.com" target="_blank" rel="noreferrer noopener">${t.open}</a></p>
<h2>2. ${t.step2}</h2>
${state.error ? `<p class="error" role="alert">${t[state.error]}</p>` : ""}
<form method="post" action="/connect" autocomplete="off">
<input type="hidden" name="token" value="${escape(state.token)}">
<label for="appleId">${t.appleId}</label>
<input id="appleId" name="appleId" type="text" inputmode="email" required maxlength="254" spellcheck="false" autocapitalize="none" value="${escape(state.appleId ?? "")}">
<label for="password">${t.password}</label>
<input id="password" name="password" type="password" required maxlength="64" autocomplete="off" placeholder="xxxx-xxxx-xxxx-xxxx">
<button type="submit">${t.submit}</button>
</form>
<p class="soft">${t.privacy}</p>`;
  return `<!DOCTYPE html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${state.done ? t.doneTitle : t.title}</title><style nonce="${state.nonce}">${CSS}</style></head>
<body><main>${content}</main></body></html>`;
}
