const buttons = document.querySelectorAll("[data-checkout]");

buttons.forEach((button) => {
  button.addEventListener("click", async () => {
    const note = button.parentElement.querySelector("[data-note]");
    const label = button.textContent;

    if (note) note.textContent = "";
    button.disabled = true;
    button.textContent = "Opening checkout";

    try {
      const response = await fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ productId: button.dataset.checkout }),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.url) {
        throw new Error(data.error || "Checkout is unavailable right now.");
      }

      window.location.href = data.url;
    } catch (error) {
      button.disabled = false;
      button.textContent = label;
      if (note) note.textContent = error.message;
    }
  });
});
