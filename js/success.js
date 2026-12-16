const box = document.getElementById("order");
const sessionId = new URLSearchParams(window.location.search).get("session_id");

function showMessage(message) {
  box.replaceChildren();
  const paragraph = document.createElement("p");
  paragraph.textContent = message;
  box.append(paragraph);
}

if (!sessionId) {
  showMessage("No order was found for this link.");
} else {
  fetch("/api/order?session_id=" + encodeURIComponent(sessionId))
    .then(async (response) => {
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "This order could not be verified.");
      return data;
    })
    .then((order) => {
      box.replaceChildren();

      const lead = document.createElement("p");
      lead.textContent = "Your payment is confirmed. Your download is ready.";
      box.append(lead);

      if (order.emailSent && order.email) {
        const mailed = document.createElement("p");
        mailed.className = "page__note";
        mailed.textContent =
          "We've also emailed this link to " + order.email + ".";
        box.append(mailed);
      }

      const downloads = document.createElement("div");
      downloads.className = "downloads";

      order.downloads.forEach((item) => {
        const link = document.createElement("a");
        link.className = "btn";
        link.href = item.url;
        link.setAttribute("download", "");
        link.textContent = "Download " + order.product;
        downloads.append(link);
      });

      box.append(downloads);

      const note = document.createElement("p");
      note.className = "page__note";
      note.textContent = "This link stays active for 24 hours. Save your file somewhere safe.";
      box.append(note);
    })
    .catch((error) => showMessage(error.message));
}
