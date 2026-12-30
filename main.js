(function () {
  "use strict";

  var MAX_429_IN_A_ROW = 5;   // give up instead of knocking on a closed door
  var MAX_FAILS_IN_A_ROW = 3;

  var $ = function (id) { return document.getElementById(id); };
  var form = $("form"), fields = $("fields"), link = $("link"), username = $("username"),
      avatarUrl = $("avatarUrl"), upload = $("imageUpload"), fileName = $("fileName"),
      removeImage = $("removeImage"), content = $("content"), count = $("count"),
      btn = $("btn"), stopBtn = $("stop"), progress = $("progress"), log = $("log");

  var uploadedImage = "";
  var uploadJob = 0;
  var controller = null;

  function report(text, bad) {
    log.textContent = text;
    log.classList.toggle("bad", !!bad);
  }

  function invalid(input, text) {
    input.setAttribute("aria-invalid", "true");
    input.focus();
    report(text, true);
  }

  // Returns the API address for a discord.com webhook, or null for anything else.
  function webhookUrl(value) {
    var url;
    try { url = new URL(value.trim()); } catch (error) { return null; }
    if (url.protocol !== "https:" || url.hostname !== "discord.com" || url.port || url.username || url.password) return null;
    var match = url.pathname.match(/^\/api(?:\/v\d+)?\/webhooks\/(\d+)\/([\w-]+)\/?$/);
    if (!match) return null;
    // v10 reports retry_after in seconds.
    var clean = new URL("https://discord.com/api/v10/webhooks/" + match[1] + "/" + match[2]);
    var thread = url.searchParams.get("thread_id");
    if (thread) clean.searchParams.set("thread_id", thread);
    return clean;
  }

  function clearUpload() {
    uploadJob += 1;
    uploadedImage = "";
    upload.value = "";
    fileName.textContent = "";
    removeImage.hidden = true;
  }

  upload.addEventListener("change", function () {
    var file = upload.files[0];
    if (!file) return;
    clearUpload();
    var job = uploadJob;
    var source = URL.createObjectURL(file);
    var image = new Image();
    image.onload = function () {
      URL.revokeObjectURL(source);
      if (job !== uploadJob) return;
      var side = Math.min(image.naturalWidth, image.naturalHeight);
      var canvas = document.createElement("canvas");
      canvas.width = canvas.height = Math.min(side, 256) || 256;
      canvas.getContext("2d").drawImage(image,
        (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side,
        0, 0, canvas.width, canvas.height);
      uploadedImage = canvas.toDataURL("image/png");
      avatarUrl.value = "";
      fileName.textContent = file.name;
      removeImage.hidden = false;
      report("Image ready.");
    };
    image.onerror = function () {
      URL.revokeObjectURL(source);
      if (job === uploadJob) report("That file is not an image this browser can read.", true);
    };
    image.src = source;
  });

  removeImage.addEventListener("click", function () {
    clearUpload();
    report("");
  });
  avatarUrl.addEventListener("input", function () {
    if (avatarUrl.value) clearUpload();
  });
  form.addEventListener("input", function (event) {
    event.target.removeAttribute("aria-invalid");
  });

  function stopped() {
    var error = new Error("Stopped");
    error.name = "AbortError";
    return error;
  }

  function sleep(ms, signal) {
    return new Promise(function (resolve, reject) {
      if (signal.aborted) return reject(stopped());
      function abort() { clearTimeout(id); reject(stopped()); }
      // setTimeout cannot hold more than about 24 days.
      var id = setTimeout(function () {
        signal.removeEventListener("abort", abort);
        resolve();
      }, Math.min(ms, 2147483647));
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  function retryAfterMs(response, data) {
    var seconds = Number(data && data.retry_after);
    if (!(seconds > 0)) seconds = Number(response.headers.get("Retry-After"));
    if (!(seconds > 0)) seconds = 5;
    return Math.ceil(seconds * 1000) + 250;
  }

  function firstMessage(node) {
    if (!node || typeof node !== "object") return "";
    if (typeof node.message === "string") return node.message;
    for (var key in node) {
      var found = firstMessage(node[key]);
      if (found) return found;
    }
    return "";
  }

  function reason(status, data) {
    if (status === 401 || status === 403 || status === 404) return "Discord does not accept this webhook (" + status + "). Check the URL.";
    var text = firstMessage(data && data.errors) || (data && data.message) || "";
    var field = data && typeof data === "object" ? (data.username || data.avatar_url || data.content) : null;
    if (!text && field) text = [].concat(field)[0];
    return "Discord returned " + status + (text ? ": " + text : "") + ".";
  }

  // One request, waiting out any rate limit Discord asks for.
  function request(url, method, body, signal, label) {
    var limited = 0;
    function attempt() {
      return fetch(url, {
        method: method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: signal
      }).then(function (response) {
        return response.json().catch(function () { return null; }).then(function (data) {
          if (response.status !== 429) return { response: response, data: data };
          limited += 1;
          var wait = retryAfterMs(response, data);
          if (limited >= MAX_429_IN_A_ROW) {
            var error = new Error("Discord keeps rate limiting this webhook. Try again later.");
            error.fatal = true;
            throw error;
          }
          report("Rate limited by Discord. Waiting " + Math.ceil(wait / 1000) + " s before " + label + ".");
          return sleep(wait, signal).then(attempt);
        });
      });
    }
    return attempt();
  }

  async function send(url, payload, total, signal) {
    var sent = 0, failed = 0, inARow = 0, lastProblem = "";

    for (var i = 0; i < total; i++) {
      if (signal.aborted) throw stopped();
      var wait = 0;
      try {
        report("Sending " + (i + 1) + " of " + total + "…" + (failed ? " (" + failed + " failed)" : ""));
        var result = await request(url, "POST", payload, signal, "message " + (i + 1));
        var response = result.response;
        if (response.ok) {
          sent += 1;
          inARow = 0;
          if (response.headers.get("X-RateLimit-Remaining") === "0") {
            wait = Math.ceil(Number(response.headers.get("X-RateLimit-Reset-After")) * 1000) || 0;
          }
        } else {
          failed += 1;
          inARow += 1;
          lastProblem = reason(response.status, result.data);
          // A 4xx answer will be the same for every copy of this message.
          if (response.status < 500) return { sent: sent, problem: lastProblem };
          wait = 2000;
        }
      } catch (error) {
        if (error.name === "AbortError") { error.sent = sent; throw error; }
        if (error.fatal) return { sent: sent, problem: error.message };
        failed += 1;
        inARow += 1;
        lastProblem = "Could not reach Discord. Check your connection.";
        wait = 2000;
      }
      progress.value = i + 1;
      if (inARow >= MAX_FAILS_IN_A_ROW) return { sent: sent, problem: lastProblem };
      if (wait && i + 1 < total) {
        try { await sleep(wait, signal); } catch (error) { error.sent = sent; throw error; }
      }
    }
    return { sent: sent, problem: failed ? failed + " failed. " + lastProblem : "" };
  }

  function setRunning(running) {
    fields.disabled = running;
    btn.disabled = running;
    stopBtn.disabled = !running;
  }

  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    if (controller) return;
    Array.prototype.forEach.call(form.querySelectorAll("[aria-invalid]"), function (el) {
      el.removeAttribute("aria-invalid");
    });

    var url = webhookUrl(link.value);
    if (!url) return invalid(link, "Paste a webhook URL that starts with https://discord.com/api/webhooks/");
    if (!content.value.trim()) return invalid(content, "Write a message first.");
    var total = Number(count.value);
    if (!Number.isInteger(total) || total < 1) return invalid(count, "The number of messages must be a whole number, 1 or more.");
    var avatar = avatarUrl.value.trim();
    if (avatar && !/^https?:\/\/\S+$/i.test(avatar)) return invalid(avatarUrl, "The avatar URL must start with https://");

    var payload = { content: content.value };
    if (username.value.trim()) payload.username = username.value.trim();
    if (avatar) payload.avatar_url = avatar;

    controller = new AbortController();
    var signal = controller.signal;
    setRunning(true);
    progress.max = total;
    progress.value = 0;
    progress.hidden = false;
    var sent = 0;

    try {
      if (!avatar && uploadedImage) {
        report("Setting the avatar…");
        // Messages only take an avatar by link, so a file has to go on the webhook itself.
        var base = new URL(url);
        base.search = "";
        var set = await request(base, "PATCH", { avatar: uploadedImage }, signal, "setting the avatar");
        if (!set.response.ok) {
          report("Avatar not saved, nothing sent. " + reason(set.response.status, set.data), true);
          return;
        }
      }
      var outcome = await send(url, payload, total, signal);
      sent = outcome.sent;
      if (!outcome.problem) report("Done. Sent " + sent + " of " + total + ".");
      else report("Sent " + sent + " of " + total + ". " + outcome.problem, true);
    } catch (error) {
      if (error.name === "AbortError") report("Stopped. Sent " + (error.sent || 0) + " of " + total + ".");
      else if (error.fatal) report(error.message, true);
      else report("Could not reach Discord. Nothing was sent.", true);
    } finally {
      controller = null;
      setRunning(false);
    }
  });

  stopBtn.addEventListener("click", function () {
    if (controller) controller.abort();
  });
})();
