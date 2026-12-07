// SPDX-License-Identifier: AGPL-3.0-only
const form = document.querySelector("form");
const tokenField = form?.querySelector<HTMLInputElement>('input[name="token"]');
const button = form?.querySelector("button");
const heading = document.querySelector("h1");
const token = location.hash.slice(1);

if (form && tokenField && button && heading) {
  if (/^[a-f0-9-]{36}$/.test(token)) {
    tokenField.value = token;
    button.disabled = false;
  } else {
    heading.textContent = form.dataset.invalid ?? "";
    form.hidden = true;
  }
}
