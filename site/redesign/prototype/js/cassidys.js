/* Cassidy's Pizza: progressive enhancements (no dependencies).
   Everything here is optional: the pages are complete without JS.
   React port: see ../../react/ for the same logic as hooks. */
(function () {
  "use strict";

  /* ---------------------------------------------------------------------
     1. Open / closed status (Pacific time)
     Hours mirror the footer copy: Sun-Thurs 11am-10pm, Fri-Sat 11am-11pm.
     Day index: 0 = Sunday ... 6 = Saturday. Times are 24h hours.
     --------------------------------------------------------------------- */
  var HOURS = {
    0: [11, 22], 1: [11, 22], 2: [11, 22], 3: [11, 22], 4: [11, 22],
    5: [11, 23], 6: [11, 23]
  };
  var DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  function hourLabel(h) {
    var suffix = h >= 12 ? "pm" : "am";
    var h12 = h % 12 === 0 ? 12 : h % 12;
    return h12 + suffix;
  }

  // Returns { day, minutes } for "now" in America/Los_Angeles.
  // ?cpnow=Fri-21:30 overrides the clock for testing.
  function pacificNow() {
    var override = /[?&]cpnow=([A-Za-z]{3})-(\d{1,2}):(\d{2})/.exec(location.search);
    if (override) {
      return {
        day: DAYS.indexOf(override[1]),
        minutes: Number(override[2]) * 60 + Number(override[3])
      };
    }
    var parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      weekday: "short",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23"
    }).formatToParts(new Date());
    var get = function (type) {
      for (var i = 0; i < parts.length; i++) if (parts[i].type === type) return parts[i].value;
      return "";
    };
    return {
      day: DAYS.indexOf(get("weekday")),
      minutes: Number(get("hour")) * 60 + Number(get("minute"))
    };
  }

  function openStatus(now) {
    var today = HOURS[now.day];
    var opens = today[0] * 60;
    var closes = today[1] * 60;
    if (now.minutes >= opens && now.minutes < closes) {
      return { state: "open", text: "Open now · Closes " + hourLabel(today[1]) };
    }
    if (now.minutes < opens) {
      return { state: "closed", text: "Closed now · Opens " + hourLabel(today[0]) };
    }
    var tomorrow = HOURS[(now.day + 1) % 7];
    return { state: "closed", text: "Closed now · Opens " + hourLabel(tomorrow[0]) + " tomorrow" };
  }

  function renderStatus() {
    var now = pacificNow();
    if (now.day < 0) return;
    var status = openStatus(now);

    var nodes = document.querySelectorAll("[data-cp-status]");
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].setAttribute("data-state", status.state);
      nodes[i].hidden = false;
      var text = nodes[i].querySelector("[data-cp-status-text]");
      if (text) text.textContent = status.text;
    }

    var rows = document.querySelectorAll(".cp-hours li[data-days]");
    for (var j = 0; j < rows.length; j++) {
      var days = rows[j].getAttribute("data-days").split(",").map(Number);
      rows[j].classList.toggle("is-today", days.indexOf(now.day) !== -1);
    }
  }

  /* ---------------------------------------------------------------------
     2. Menu category bar: highlight the section in view
     --------------------------------------------------------------------- */
  function initScrollSpy() {
    var links = document.querySelectorAll(".cp-catnav a[href^='#']");
    if (!links.length || !("IntersectionObserver" in window)) return;

    var byId = {};
    var sections = [];
    for (var i = 0; i < links.length; i++) {
      var id = links[i].getAttribute("href").slice(1);
      var section = document.getElementById(id);
      if (section) {
        byId[id] = links[i];
        sections.push(section);
      }
    }

    function setActive(id) {
      for (var key in byId) {
        var on = key === id;
        byId[key].classList.toggle("is-active", on);
        if (on) {
          byId[key].setAttribute("aria-current", "true");
          // keep the active tab visible on narrow screens
          var bar = byId[key].closest("ul");
          if (bar && bar.scrollWidth > bar.clientWidth) {
            bar.scrollTo({ left: byId[key].offsetLeft - 16, behavior: "smooth" });
          }
        } else {
          byId[key].removeAttribute("aria-current");
        }
      }
    }

    var visible = {};
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) { visible[entry.target.id] = entry.isIntersecting; });
      for (var k = 0; k < sections.length; k++) {
        if (visible[sections[k].id]) { setActive(sections[k].id); return; }
      }
    }, { rootMargin: "-30% 0px -60% 0px" });

    sections.forEach(function (s) { observer.observe(s); });
    setActive(sections[0].id);
  }

  /* ---------------------------------------------------------------------
     3. Footer year
     --------------------------------------------------------------------- */
  function renderYear() {
    var nodes = document.querySelectorAll("[data-cp-year]");
    var year = String(new Date().getFullYear());
    for (var i = 0; i < nodes.length; i++) nodes[i].textContent = year;
  }

  function init() {
    renderStatus();
    renderYear();
    initScrollSpy();
    setInterval(renderStatus, 60 * 1000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
