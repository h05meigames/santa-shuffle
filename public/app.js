// Santa Shuffle frontend. All rules live on the server; this page only
// renders what the API returns, using textContent (never innerHTML) for
// user supplied values.
const params = new URLSearchParams(location.search);
const groupId = params.get("g");
const revealToken = params.get("token");

const messageEl = document.getElementById("message");
const viewLanding = document.getElementById("view-landing");
const viewGroup = document.getElementById("view-group");
const viewReveal = document.getElementById("view-reveal");

function showMessage(text, isError) {
  messageEl.textContent = text;
  messageEl.style.color = isError ? "#b91c1c" : "#166534";
}

function orgKey(id) {
  return "santa-organizer-" + id;
}
function memberKey(id) {
  return "santa-member-" + id;
}

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ("Request failed: " + res.status));
  return data;
}

function showSection(el) {
  for (const v of [viewLanding, viewGroup, viewReveal]) v.hidden = true;
  el.hidden = false;
}

// Landing: create a group.
document.getElementById("form-create").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = document.getElementById("group-name").value;
  try {
    const data = await api("/api/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    localStorage.setItem(orgKey(data.id), data.organizerToken);
    location.href = "/?g=" + encodeURIComponent(data.id);
  } catch (err) {
    showMessage(err.message, true);
  }
});

// Group view.
async function loadGroup() {
  try {
    const group = await api("/api/groups/" + encodeURIComponent(groupId));
    document.getElementById("group-title").textContent = group.name;
    const status = group.drawn
      ? "Draw complete. Members can open their secret links to see their recipient."
      : group.locked
        ? "Locked. Waiting for the organizer to draw names."
        : "Open for joining. Share the link below so members can join.";
    document.getElementById("group-status").textContent = status;

    const list = document.getElementById("member-list");
    list.textContent = "";
    if (group.members.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No members yet. Be the first to join!";
      list.appendChild(li);
    }
    for (const m of group.members) {
      const li = document.createElement("li");
      li.textContent = m.name + " (" + m.hintCount + (m.hintCount === 1 ? " hint)" : " hints)");
      list.appendChild(li);
    }

    const shareUrl = location.origin + "/?g=" + encodeURIComponent(group.id);
    document.getElementById("share-link").value = shareUrl;

    const joinForm = document.getElementById("form-join");
    joinForm.hidden = group.locked;
    if (group.locked) joinForm.style.display = "none";

    const memberToken = localStorage.getItem(memberKey(group.id));
    if (memberToken) {
      document.getElementById("join-success").hidden = false;
      document.getElementById("reveal-link").value =
        location.origin + "/?g=" + encodeURIComponent(group.id) +
        "&token=" + encodeURIComponent(memberToken);
    }

    const organizerToken = localStorage.getItem(orgKey(group.id));
    const orgBox = document.getElementById("organizer-box");
    if (organizerToken) {
      orgBox.hidden = false;
      document.getElementById("organizer-note").textContent =
        "You are the organizer of this group.";
      document.getElementById("btn-lock").disabled = group.locked;
      document.getElementById("btn-draw").disabled = !group.locked || group.drawn;
      document.getElementById("btn-lock").onclick = async () => {
        try {
          await api("/api/groups/" + encodeURIComponent(group.id) + "/lock", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ organizerToken }),
          });
          showMessage("Group locked.");
          loadGroup();
        } catch (err) {
          showMessage(err.message, true);
        }
      };
      document.getElementById("btn-draw").onclick = async () => {
        try {
          await api("/api/groups/" + encodeURIComponent(group.id) + "/draw", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ organizerToken }),
          });
          showMessage("Names drawn! Members can now open their secret links.");
          loadGroup();
        } catch (err) {
          showMessage(err.message, true);
        }
      };
    }
  } catch (err) {
    showMessage(err.message, true);
  }
}

document.getElementById("btn-copy").addEventListener("click", () => {
  const input = document.getElementById("share-link");
  input.select();
  navigator.clipboard.writeText(input.value).catch(() => {});
  showMessage("Link copied.");
});

document.getElementById("btn-copy-reveal").addEventListener("click", () => {
  const input = document.getElementById("reveal-link");
  input.select();
  navigator.clipboard.writeText(input.value).catch(() => {});
  showMessage("Secret link copied. Keep it private.");
});

document.getElementById("form-join").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = document.getElementById("join-name").value;
  const hints = Array.from(document.querySelectorAll(".hint"))
    .map((i) => i.value)
    .filter((v) => v.trim() !== "");
  try {
    const data = await api("/api/groups/" + encodeURIComponent(groupId) + "/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, hints }),
    });
    localStorage.setItem(memberKey(groupId), data.token);
    showMessage("Welcome to the group, " + data.name + "!");
    loadGroup();
  } catch (err) {
    showMessage(err.message, true);
  }
});

// Reveal view.
async function loadReveal() {
  try {
    const data = await api(
      "/api/groups/" + encodeURIComponent(groupId) + "/reveal?token=" + encodeURIComponent(revealToken),
    );
    document.getElementById("reveal-pending").hidden = true;
    document.getElementById("reveal-result").hidden = false;
    document.getElementById("reveal-you").textContent = data.yourName;
    document.getElementById("reveal-recipient").textContent = data.recipientName;
    const hints = document.getElementById("reveal-hints");
    hints.textContent = "";
    if (data.recipientHints.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No hints left. Surprise them!";
      hints.appendChild(li);
    }
    for (const h of data.recipientHints) {
      const li = document.createElement("li");
      li.textContent = h;
      hints.appendChild(li);
    }
  } catch (err) {
    if (err.message === "The draw has not happened yet") {
      document.getElementById("reveal-pending").hidden = false;
    } else {
      showMessage(err.message, true);
    }
  }
}

if (groupId && revealToken) {
  showSection(viewReveal);
  loadReveal();
} else if (groupId) {
  showSection(viewGroup);
  loadGroup();
} else {
  showSection(viewLanding);
}
