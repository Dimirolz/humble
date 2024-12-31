// NOTE: there is many options how to make a request
// 1. XMLHttpRequest
// 2. Img pixel
// 3. Fetch
// 4. SendBeacon
// 5. Fetch + keepalive (firefox recently start support it)

// Humble Analytics Script
(function () {
  const script = document.currentScript;
  const endpoint = new URL(script.src).origin + "/api/hit";

  function getScreenType() {
    const width = window.innerWidth;
    if (width <= 480) return "mobile";
    if (width <= 768) return "tablet";
    if (width <= 1024) return "laptop";
    return "desktop";
  }

  function collectData() {
    return {
      // url
      u: window.location.href,
      // referrer
      r: document.referrer,
      // screen
      s: getScreenType(),
      // site id
      d: "123",
    };
  }

  function sendXHR(data) {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", endpoint, !0);
    xhr.setRequestHeader("Content-Type", "text/plain");
    xhr.send(JSON.stringify(data));
  }

  function sendPageview() {
    const data = collectData();
    sendXHR(data);
  }

  // Send pageview on load
  sendPageview();
})();
