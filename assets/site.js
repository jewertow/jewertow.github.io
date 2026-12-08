(function () {
  "use strict";

  document.querySelectorAll(".article pre").forEach(function (pre) {
    const wrapper = document.createElement("div");
    wrapper.className = "copy-wrap";
    pre.parentNode.insertBefore(wrapper, pre);
    wrapper.appendChild(pre);

    const button = document.createElement("button");
    button.className = "copy-button";
    button.type = "button";
    button.textContent = "Copy";
    button.setAttribute("aria-label", "Copy command to clipboard");

    async function copyCommand() {
      const command = pre.innerText.trim();
      try {
        await navigator.clipboard.writeText(command);
      } catch (error) {
        const area = document.createElement("textarea");
        area.value = command;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.left = "-9999px";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      button.textContent = "Copied";
      button.classList.add("copied");
      setTimeout(function () {
        button.textContent = "Copy";
        button.classList.remove("copied");
      }, 1800);
    }

    button.addEventListener("click", function () {
      copyCommand().catch(function () {
        button.textContent = "Copy failed";
        setTimeout(function () { button.textContent = "Copy"; }, 1800);
      });
    });
    wrapper.appendChild(button);
  });
})();
