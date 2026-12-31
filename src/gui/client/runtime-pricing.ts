/** An isolated price draft. Reads and writes use the same user settings API as the other clients. */
export const RUNTIME_PRICING = String.raw`
function rtPriceProvider(d, id) {
  const providers = d?.settings?.providers
  if (
    !Array.isArray(providers) ||
    typeof d.settings_revision !== "string" ||
    !/^sr1_[0-9a-f]{64}$/.test(d.settings_revision) ||
    d.settings_unavailable !== undefined ||
    d.withheld !== undefined
  )
    return null
  const matches = providers.filter((p) => p?.id === id)
  return matches.length === 1 ? matches[0] : null
}
function rtPriceId(value) {
  return (
    typeof value === "string" &&
    value !== "" &&
    value !== "__proto__" &&
    value.trim() === value &&
    value.length <= 200 &&
    cleanDisplayLine(value) === value &&
    showFormatting(value) === value &&
    !rtHidden(value) &&
    !/[\p{Cs}\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)
  )
}
function rtPriceEditor(d, id, entry) {
  const provider = rtPriceProvider(d, id)
  if (!provider) return toast("Refresh the provider settings before changing a price.")
  const epoch = projectEpoch
  const master = d.settings.master
  const checked = rtTests.get(id)
  const listed =
    checked?.signature === rtTestSignature(provider, d.settings_revision) ? checked.models?.names || [] : []
  const names = Array.from(
    new Set(
      [
        ...(master?.provider === id ? [master.model] : []),
        provider.default_model,
        ...Object.keys(provider.pricing || {}),
        ...listed,
      ].filter(rtPriceId),
    ),
  ).slice(0, 200)
  const { form } = modal(
    "Model prices",
    '<div class="rt-price"><p class="rt-price-owner">Provider · <strong>' +
      esc(id) +
      "</strong> · All projects</p>" +
      '<div class="field"><label for="rtPriceModel">Model ID</label>' +
      '<input id="rtPriceModel" name="model" list="rtPriceNames" required spellcheck="false" autocomplete="off" placeholder="Choose or enter an exact model ID">' +
      '<datalist id="rtPriceNames">' +
      names.map((n) => '<option value="' + esc(n) + '"></option>').join("") +
      "</datalist></div>" +
      '<div class="rt-price-value" aria-live="polite"><span>Current rates</span><strong id="rtPriceNow"></strong></div>' +
      '<p class="field-help">Enter rates per million tokens in your budget currency. A zero rate means that side is free.</p>' +
      '<div class="inline-fields">' +
      '<div class="field"><label for="rtPriceInput">Input rate</label><input id="rtPriceInput" name="input" type="text" inputmode="decimal" required autocomplete="off" placeholder="Unknown"></div>' +
      '<div class="field"><label for="rtPriceOutput">Output rate</label><input id="rtPriceOutput" name="output" type="text" inputmode="decimal" required autocomplete="off" placeholder="Unknown"></div>' +
      '</div><label class="check-row" id="rtPriceRemoval" hidden><input type="checkbox" id="rtPriceRemove" name="remove"> Remove price for this model</label></div>',
    "Review price",
    (data) => {
      if (epoch !== projectEpoch || !form.isConnected) return
      const model = data.get("model")
      if (!rtPriceId(model))
        return formError("Enter a visible model ID of up to 200 characters without surrounding spaces.")
      const before = rtPriceView(provider.pricing, model, rtPriceMax)
      if (!before) return formError("The saved price cannot be read. Check the settings first.")
      const remove = data.has("remove")
      const patch = { provider: id, model }
      if (remove) {
        if (!before.present) return formError("This model has no price to remove.")
        patch.remove = true
      } else {
        const i = rtPriceInput(data.get("input") || "", rtPriceMax),
          o = rtPriceInput(data.get("output") || "", rtPriceMax)
        if (i === null || o === null) return formError("Enter both rates as numbers between 0 and " + rtPriceMax + ".")
        if (before.input_per_mtok === i && before.output_per_mtok === o) return formError("The rates are unchanged.")
        patch.input_per_mtok = i
        patch.output_per_mtok = o
      }
      rtPriceReview(d, patch, before)
    },
  )
  const model = form.elements.model,
    input = form.elements.input,
    output = form.elements.output,
    remove = form.elements.remove
  const lock = () => {
    input.disabled = output.disabled = remove.checked
  }
  const load = () => {
    const key = model.value
    const now = rtPriceId(key) ? rtPriceView(provider.pricing, key, rtPriceMax) : null
    $("#rtPriceNow").textContent = now ? rtPriceLabel(now) : "Enter a model ID"
    $("#rtPriceRemoval").hidden = !now?.present
    remove.checked = false
    input.value = now?.input_per_mtok ?? ""
    output.value = now?.output_per_mtok ?? ""
    lock()
  }
  model.value = entry?.model ?? names[0] ?? ""
  load()
  if (entry) {
    form.dataset.edited = "true"
    if (entry.remove) remove.checked = !$("#rtPriceRemoval").hidden
    else {
      input.value = entry.input_per_mtok
      output.value = entry.output_per_mtok
    }
    lock()
  }
  remove.onchange = lock
  model.oninput = () => {
    const edited = input.value || output.value || remove.checked
    load()
    if (edited) $("#rtPriceNow").textContent += " · Rates reset for this model"
  }
  model.focus()
}

function rtPriceSummary(caption, price) {
  return '<div class="rt-price-value"><span>' + esc(caption) + "</span><strong>" + esc(price) + "</strong></div>"
}
function rtPriceReview(d, patch, before) {
  const epoch = projectEpoch
  const id = patch.provider,
    model = patch.model
  const proposed = patch.remove ? "Remove price" : rtPriceLabel({ present: true, ...patch })
  const detail =
    '<div class="rt-price"><p class="rt-price-owner">Provider · ' +
    esc(id) +
    " · All projects</p>" +
    "<p>Model · <code>" +
    esc(model) +
    "</code></p>" +
    "<p>Rates per million tokens</p>" +
    rtPriceSummary("Current", rtPriceLabel(before)) +
    rtPriceSummary("Proposed", proposed) +
    '<p class="field-help">' +
    (patch.remove
      ? "A cost limit can block requests until both rates are set again."
      : "Check both rates in your budget currency.") +
    " Past usage and other models stay unchanged.</p></div>"
  const { form } = modal(
    "Review price",
    detail + '<button type="button" id="rtPriceEdit">Edit rates</button>',
    patch.remove ? "Remove price" : "Save price",
    async () => {
      if (!form.isConnected || epoch !== projectEpoch) return
      const revision = d.settings_revision
      let result
      try {
        result = await api("/api/runtime/settings", {
          method: "POST",
          body: JSON.stringify({ model_pricing: patch, expected_revision: revision }),
        })
      } catch {}
      if (!form.isConnected || epoch !== projectEpoch) return
      const saved = result?.ok === true && rtPriceProvider(result.data, id)
      const matches =
        saved &&
        rtConfirmedPrice(patch, revision, result.data.settings_revision, rtPriceView(saved.pricing, model, rtPriceMax))
      const conflict = result?.ok === false && result?.data?.settings_reason === "conflict"
      form.dataset.requiresRefresh = "true"
      closeModal()
      if (app.route !== "runtime-settings") return
      const prior = runtimeSnap
      await renderRuntimeSettings()
      if (projectEpoch !== epoch || app.route !== "runtime-settings" || $("#modalForm")) return
      const latest = prior === runtimeSnap ? null : runtimeSnap,
        provider = rtPriceProvider(latest, id)
      const current = provider && rtPriceView(provider.pricing, model, rtPriceMax)
      if (matches && provider && latest.settings_revision === result.data.settings_revision) {
        toast(patch.remove ? "Price removed." : "Price saved.")
        document.querySelector('[data-rt-prices="' + id + '"]')?.focus({ preventScroll: true })
        return
      }
      const same = provider && rtPriceProvider(d, id)
      const retry =
        conflict &&
        current &&
        same &&
        latest.settings_revision !== revision &&
        provider.base_url === same.base_url &&
        provider.kind === same.kind &&
        JSON.stringify(provider.credential) === JSON.stringify(same.credential) &&
        (!patch.remove || current.present)
      const explanation = matches
        ? "Saved, but settings changed again or could not be read."
        : conflict
          ? "Another client updated settings. This price change was refused."
          : "The change may have been saved. No request was repeated. Check the current price before editing again."
      modal(
        conflict ? "Settings changed" : matches ? "Check current price" : "Price change unconfirmed",
        "<p>" +
          esc(explanation) +
          "</p>" +
          detail +
          rtPriceSummary("Latest read", current ? rtPriceLabel(current) : "Unavailable") +
          (retry ? '<button type="button" id="rtPriceRetry">Review against latest</button>' : ""),
        null,
      )
      if (retry) $("#rtPriceRetry").onclick = () => rtPriceEditor(latest, id, patch)
    },
  )
  form.dataset.edited = "true"
  if (patch.remove) form.querySelector("[type=submit]").className = "danger"
  $("#rtPriceEdit").onclick = () => rtPriceEditor(d, id, patch)
  reviewPages(form)
}
`
