// The status screen: it shows what the app last learned about the address.
const { invoke } = window.__TAURI__.core;
const $ = (id) => document.getElementById(id);

function words(outcome, host) {
  // A tailnet name is long: its first label is the computer. An IP address stays whole.
  const name = /^[\d.]+$|^\[/.test(host) ? host : host.split(".")[0];
  switch (outcome?.kind) {
    case "name-not-found": return ["Tailscale looks off on this computer", "Turn it on. The app checks again every 10 seconds."];
    case "no-answer": return [`${name} is not answering`, "It may be asleep or offline. The app checks again every 10 seconds."];
    case "service-down": return [`The Foundry service is not running`, `${name} is on. The app checks again every 10 seconds.`];
    case "wrong-address": return ["Foundry does not answer to this address", "Change it to the address you use in a browser."];
    case "other": return ["Foundry could not be reached", "The app checks again every 10 seconds."];
    case "ok": return ["Opening Foundry…", ""];
    default: return ["Checking the address…", ""];
  }
}

const set = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };

async function render() {
  const { address, version, outcome, view } = await invoke("status");
  const about = view === "about";
  const editing = view === "address";
  const [title, help] = about ? ["About Foundry", ""] : editing ? ["Change address", ""] : words(outcome, new URL(address).hostname);
  set("title", title);
  set("help", help);
  set("detail", outcome?.kind === "other" && !view ? outcome.detail : "");
  $("detail").hidden = !$("detail").textContent;
  if (editing && $("form").hidden) {
    $("address").value = address;
    $("refused").hidden = true;
  }
  $("form").hidden = !editing;
  $("buttons").hidden = editing;
  $("retry").hidden = about;
  $("back").hidden = !about;
  set("about", `Version ${version} · ${address}`);
}

$("retry").onclick = () => invoke("retry").then(render);
$("change").onclick = () => invoke("hold").then(render);
$("cancel").onclick = () => invoke("back").then(render);
$("back").onclick = () => invoke("back").then(render);
$("form").onsubmit = (event) => {
  event.preventDefault();
  invoke("set_address", { address: $("address").value }).then(render, (reason) => {
    $("refused").textContent = reason;
    $("refused").hidden = false;
  });
};

render();
setInterval(render, 500);
