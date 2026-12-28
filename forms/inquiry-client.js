/*
 * Dexite inquiry form client. Plain script, no build step.
 * Use: <form data-inquiry-form> ... </form>
 *      <p data-inquiry-status role="status" aria-live="polite"></p>
 *      <script src="/forms/inquiry-client.js" defer></script>
 *
 * Field names: name, email, business, website, service, otherService, timeline,
 * message (or brief). The script adds the hidden spam fields itself.
 * The Worker sends one email to dex@dexite.dev only. The visitor gets no email.
 */
(function () {
  const ENDPOINT = "/api/inquiry";
  const FALLBACK = "dex@dexite.dev";

  function hidden(form, name, value) {
    let input = form.querySelector('input[name="' + name + '"]');
    if (!input) {
      input = document.createElement("input");
      input.type = "hidden";
      input.name = name;
      form.appendChild(input);
    }
    if (value !== undefined) input.value = value;
    return input;
  }

  function honeypot(form) {
    if (form.querySelector('input[name="company_url"]')) return;
    // Off screen, not display:none, so simple bots still fill it. People never see it.
    const wrap = document.createElement("div");
    wrap.setAttribute("aria-hidden", "true");
    wrap.style.cssText = "position:absolute;left:-10000px;top:auto;width:1px;height:1px;overflow:hidden";
    const input = document.createElement("input");
    input.type = "text";
    input.name = "company_url";
    input.tabIndex = -1;
    input.autocomplete = "off";
    wrap.appendChild(input);
    form.appendChild(wrap);
  }

  function setup(form) {
    const status = document.querySelector("[data-inquiry-status]") || form.querySelector("[role=status]");
    const button = form.querySelector('[type="submit"]');
    hidden(form, "startedAt", String(Date.now()));
    honeypot(form);

    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      if (form.dataset.sending === "1") return;
      if (typeof form.reportValidity === "function" && !form.reportValidity()) return;
      const data = Object.fromEntries(new FormData(form));
      const token = form.querySelector('[name="cf-turnstile-response"]');
      if (token) data.turnstileToken = token.value;

      form.dataset.sending = "1";
      if (button) button.disabled = true;
      if (status) status.textContent = "Sending...";
      let answer = { ok: false, error: "" };
      try {
        const res = await fetch(ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(data),
        });
        answer = await res.json().catch(function () { return { ok: false }; });
        answer.ok = res.ok && answer.ok === true;
      } catch (e) {
        answer = { ok: false };
      }
      form.dataset.sending = "";
      if (button) button.disabled = false;

      if (answer.ok) {
        form.reset();
        hidden(form, "startedAt", String(Date.now()));
        if (status) status.textContent = "Thank you. We have your message and will reply by email.";
        form.dispatchEvent(new CustomEvent("inquiry:sent"));
        return;
      }
      if (window.turnstile && typeof window.turnstile.reset === "function") window.turnstile.reset();
      const fields = answer.fields || {};
      Object.keys(fields).forEach(function (name) {
        const input = form.querySelector('[name="' + name + '"]');
        if (input) input.setAttribute("aria-invalid", "true");
      });
      if (status) status.textContent = answer.error || ("We could not send your message. Please email " + FALLBACK + ".");
      form.dispatchEvent(new CustomEvent("inquiry:failed", { detail: answer }));
    });
  }

  document.querySelectorAll("form[data-inquiry-form]").forEach(setup);
})();
