"use strict";

(() => {
  const telegram = window.Telegram?.WebApp;
  const appMatch = window.location.pathname.match(/\/user-scheduler\/chats\/(\d+)\/?$/);
  const $ = (id) => document.getElementById(id);
  const list = $("chatList");
  const selected = new Set();
  let targets = [];

  function setStatus(message, type = "") {
    const status = $("status");
    status.textContent = message || "";
    status.className = type;
  }

  if (!telegram || !telegram.initData || !appMatch) {
    setStatus("Oynani Telegram ichidan qayta oching.", "error");
    $("summary").textContent = "";
    return;
  }

  telegram.ready();
  telegram.expand();
  try {
    telegram.setHeaderColor("#0e1621");
    telegram.setBackgroundColor("#0e1621");
  } catch {}

  const botId = appMatch[1];
  const pathPrefix = window.location.pathname.replace(/\/user-scheduler\/chats\/\d+\/?$/, "");
  const apiBase = `${pathPrefix}/user-scheduler/api/${botId}`;

  async function request(action, payload = {}) {
    const response = await fetch(`${apiBase}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      credentials: "omit",
      body: JSON.stringify({ initData: telegram.initData, ...payload }),
    });
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error("Serverdan noto‘g‘ri javob olindi.");
    }
    if (!response.ok) throw new Error(result.error || "So‘rov bajarilmadi.");
    return result;
  }

  function visibleTargets() {
    const query = $("search").value.trim().toLocaleLowerCase();
    return targets.filter((target) => target.title.toLocaleLowerCase().includes(query));
  }

  function updateSummary() {
    const visible = visibleTargets().length;
    $("summary").textContent =
      `${targets.length} ta shaxsiy chat · ${selected.size} ta tanlandi` +
      (visible !== targets.length ? ` · ${visible} ta topildi` : "");
    $("saveBtn").disabled = selected.size === 0;
    $("saveBtn").textContent = selected.size
      ? `Tanlovni saqlash (${selected.size})`
      : "Tanlovni saqlash";
  }

  function render() {
    list.replaceChildren();
    const visible = visibleTargets();
    if (!visible.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = targets.length ? "Qidiruv bo‘yicha chat topilmadi." : "Shaxsiy chatlar topilmadi.";
      list.appendChild(empty);
      updateSummary();
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const target of visible) {
      const label = document.createElement("label");
      label.className = "chat";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = selected.has(target.peerId);
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) selected.add(target.peerId);
        else selected.delete(target.peerId);
        updateSummary();
      });
      const text = document.createElement("span");
      const name = document.createElement("span");
      name.className = "chat-name";
      name.textContent = target.title;
      const id = document.createElement("span");
      id.className = "chat-id";
      id.textContent = `ID: ${target.peerId}`;
      text.append(name, id);
      label.append(checkbox, text);
      fragment.appendChild(label);
    }
    list.appendChild(fragment);
    updateSummary();
  }

  $("search").addEventListener("input", render);
  $("selectVisible").addEventListener("click", () => {
    visibleTargets().forEach((target) => selected.add(target.peerId));
    render();
  });
  $("clearSelection").addEventListener("click", () => {
    selected.clear();
    render();
  });
  $("saveBtn").addEventListener("click", async () => {
    const button = $("saveBtn");
    button.disabled = true;
    setStatus("Tanlov saqlanmoqda…");
    try {
      const result = await request("select-private-chats", {
        peerIds: [...selected],
      });
      setStatus(`${result.selectedCount} ta chat tanlandi. Bot chatiga qayting.`, "success");
      try {
        telegram.HapticFeedback?.notificationOccurred("success");
      } catch {}
      window.setTimeout(() => telegram.close(), 450);
    } catch (error) {
      setStatus(error.message, "error");
      button.disabled = selected.size === 0;
      try {
        telegram.HapticFeedback?.notificationOccurred("error");
      } catch {}
    }
  });

  async function loadTargets() {
    setStatus("Chatlar yuklanmoqda…");
    $("saveBtn").disabled = true;
    try {
      const result = await request("private-chats");
      targets = Array.isArray(result.targets) ? result.targets : [];
      (Array.isArray(result.selectedPeerIds) ? result.selectedPeerIds : [])
        .forEach((peerId) => selected.add(peerId));
      setStatus("");
      render();
    } catch (error) {
      $("summary").textContent = "";
      list.replaceChildren();
      setStatus(error.message, "error");
    }
  }

  void loadTargets();
})();
