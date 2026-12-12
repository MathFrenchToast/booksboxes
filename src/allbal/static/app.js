/**
 * AllBAL — Application Frontend JavaScript
 * Méta-annuaire et cartographie interactive des Boîtes à Livres
 */

document.addEventListener("DOMContentLoaded", () => {
  // --- Emplacement par défaut générique (surchargé par /api/config si configuré côté serveur) ---
  const DEFAULT_LOCATION = {
    lat: 48.8566,
    lon: 2.3522,
    label: "Paris, France",
    radiusKm: 20,
  };

  // --- État de l'application ---
  const state = {
    currentCenter: [DEFAULT_LOCATION.lat, DEFAULT_LOCATION.lon],
    currentRadiusKm: DEFAULT_LOCATION.radiusKm,
    activeMarkerMap: new Map(), // id -> { marker, item }
    searchCircle: null,
    centerMarker: null,
    cachedStats: null,
  };

  // --- Sélecteurs DOM ---
  const mapElement = document.getElementById("map");
  const addressInput = document.getElementById("address-input");
  const clearSearchBtn = document.getElementById("clear-search-btn");
  const autocompleteList = document.getElementById("autocomplete-list");
  const locateBtn = document.getElementById("locate-btn");
  const radiusSelect = document.getElementById("radius-select");
  const exportBtn = document.getElementById("export-btn");
  const filterPhotoCheckbox = document.getElementById("filter-photo");
  const syncOnlineCheckbox = document.getElementById("sync-online");
  const sourceCheckboxes = document.querySelectorAll('input[name="source"]');
  const itemsContainer = document.getElementById("items-container");
  const resultsCountEl = document.getElementById("results-count");
  const resultsPerimeterEl = document.getElementById("results-perimeter");
  const loadingSpinner = document.getElementById("loading-spinner");
  const zoneStatusBanner = document.getElementById("zone-status-banner");
  const photoModal = document.getElementById("photo-modal");
  const modalImg = document.getElementById("modal-img");
  const modalCaption = document.getElementById("modal-caption");
  const modalClose = document.getElementById("modal-close");
  const modalBackdrop = document.getElementById("modal-backdrop");
  const modalSpinner = document.getElementById("modal-spinner");
  const modalSourceLink = document.getElementById("modal-source-link");
  const modalDirectImgLink = document.getElementById("modal-direct-img-link");
  const toggleListBtn = document.getElementById("toggle-list-btn");
  const toggleMapBtn = document.getElementById("toggle-map-btn");
  const mainLayout = document.querySelector(".main-layout");

  // --- 1. Initialisation de la carte Leaflet ---
  const map = L.map(mapElement, {
    center: [DEFAULT_LOCATION.lat, DEFAULT_LOCATION.lon],
    zoom: 12,
    zoomControl: true,
  });

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);

  const markerClusterGroup = L.markerClusterGroup({
    maxClusterRadius: 45,
    spiderfyOnMaxZoom: true,
    showCoverageOnHover: false,
    zoomToBoundsOnClick: true,
  });
  map.addLayer(markerClusterGroup);

  // Recalcul forcé de la taille Leaflet (indispensable sous Firefox / Flexbox)
  function invalidateMapSize() {
    map.invalidateSize();
  }
  setTimeout(invalidateMapSize, 100);
  setTimeout(invalidateMapSize, 300);

  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => {
      invalidateMapSize();
    });
    ro.observe(mapElement);
  }

  // --- 2. Initialisation des statistiques globales ---
  async function loadGlobalStats() {
    try {
      const res = await fetch("/api/stats");
      if (!res.ok) return;
      const stats = await res.json();
      state.cachedStats = stats;

      // Mise à jour de la bannière
      document.getElementById("stat-total-bookcases").textContent = stats.total_bookcases.toLocaleString("fr-FR");
      document.getElementById("stat-multi-sources").textContent = stats.multi_source_bookcases.toLocaleString("fr-FR");
      document.getElementById("stat-with-photo").textContent = stats.bookcases_with_photo.toLocaleString("fr-FR");

      // Mise à jour des compteurs individuels par source
      if (stats.raw_by_source) {
        for (const [source, count] of Object.entries(stats.raw_by_source)) {
          const el = document.getElementById(`count-${source}`);
          if (el) {
            el.textContent = `(${count.toLocaleString("fr-FR")})`;
          }
        }
      }
    } catch (err) {
      console.warn("Impossible de charger les statistiques globales :", err);
    }
  }

  // --- 3. Autocomplétion BAN (Base Adresse Nationale) ---
  let debounceTimeout = null;

  addressInput.addEventListener("input", (e) => {
    const query = e.target.value.trim();
    clearSearchBtn.style.display = query.length > 0 ? "block" : "none";

    clearTimeout(debounceTimeout);
    if (query.length < 3) {
      autocompleteList.style.display = "none";
      autocompleteList.innerHTML = "";
      return;
    }

    debounceTimeout = setTimeout(() => {
      fetchBANSuggestions(query);
    }, 280);
  });

  clearSearchBtn.addEventListener("click", () => {
    addressInput.value = "";
    clearSearchBtn.style.display = "none";
    autocompleteList.style.display = "none";
    addressInput.focus();
  });

  async function fetchBANSuggestions(query) {
    try {
      const url = `https://api-adresse.data.gouv.fr/search/?q=${encodeURIComponent(query)}&autocomplete=1&limit=5`;
      const res = await fetch(url);
      if (!res.ok) return;
      const data = await res.json();

      autocompleteList.textContent = "";
      if (!data.features || data.features.length === 0) {
        autocompleteList.style.display = "none";
        return;
      }

      data.features.forEach((feat) => {
        const li = document.createElement("li");
        li.className = "autocomplete-item";
        const labelSpan = document.createElement("span");
        labelSpan.className = "item-label";
        labelSpan.textContent = feat.properties.label || "";
        const ctxSpan = document.createElement("span");
        ctxSpan.className = "item-context";
        ctxSpan.textContent = feat.properties.context || "";
        li.append(labelSpan, ctxSpan);
        li.addEventListener("click", () => {
          const [lon, lat] = feat.geometry.coordinates;
          addressInput.value = feat.properties.label;
          autocompleteList.style.display = "none";
          triggerSearch(lat, lon, feat.properties.label);
        });
        autocompleteList.appendChild(li);
      });

      autocompleteList.style.display = "block";
    } catch (err) {
      console.warn("Erreur autocomplétion BAN :", err);
    }
  }

  // Fermer la liste de suggestions au clic extérieur
  document.addEventListener("click", (e) => {
    if (!addressInput.contains(e.target) && !autocompleteList.contains(e.target)) {
      autocompleteList.style.display = "none";
    }
  });

  // --- 4. Géolocalisation « Autour de moi » ---
  locateBtn.addEventListener("click", () => {
    if (!navigator.geolocation) {
      alert("La géolocalisation n'est pas supportée par votre navigateur.");
      return;
    }

    locateBtn.disabled = true;
    locateBtn.classList.add("loading");
    locateBtn.querySelector("span:last-child").textContent = "Localisation...";

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        locateBtn.disabled = false;
        locateBtn.querySelector("span:last-child").textContent = "Autour de moi";
        const lat = pos.coords.latitude;
        const lon = pos.coords.longitude;
        addressInput.value = `Ma position GPS (${lat.toFixed(4)}, ${lon.toFixed(4)})`;
        clearSearchBtn.style.display = "block";
        triggerSearch(lat, lon, "Ma position");
      },
      (err) => {
        locateBtn.disabled = false;
        locateBtn.querySelector("span:last-child").textContent = "Autour de moi";
        let msg = "Impossible d'obtenir votre position GPS.";
        if (err.code === 1) msg = "Accès à la géolocalisation refusé.";
        else if (err.code === 2) msg = "Position indisponible.";
        else if (err.code === 3) msg = "Délai de géolocalisation dépassé.";
        alert(msg);
      },
      { timeout: 10000, enableHighAccuracy: true }
    );
  });

  // --- 5. Lancement d'une recherche par périmètre ---
  radiusSelect.addEventListener("change", () => {
    state.currentRadiusKm = parseFloat(radiusSelect.value);
    if (state.currentCenter) {
      triggerSearch(state.currentCenter[0], state.currentCenter[1]);
    }
  });

  filterPhotoCheckbox.addEventListener("change", () => {
    if (state.currentCenter) {
      triggerSearch(state.currentCenter[0], state.currentCenter[1]);
    }
  });

  sourceCheckboxes.forEach((cb) => {
    cb.addEventListener("change", () => {
      if (state.currentCenter) {
        triggerSearch(state.currentCenter[0], state.currentCenter[1]);
      }
    });
  });

  function getSelectedSources() {
    return Array.from(sourceCheckboxes)
      .filter((cb) => cb.checked)
      .map((cb) => cb.value);
  }

  async function triggerSearch(lat, lon, locationLabel = "") {
    state.currentCenter = [lat, lon];
    state.currentRadiusKm = parseFloat(radiusSelect.value);

    loadingSpinner.style.display = "inline-block";
    zoneStatusBanner.style.display = "none";

    const sources = getSelectedSources();
    const hasPhoto = filterPhotoCheckbox.checked;
    const syncOnline = syncOnlineCheckbox.checked;

    // Construction de l'URL de lecture (GET sans effets de bord)
    const params = new URLSearchParams({
      lat: lat.toString(),
      lon: lon.toString(),
      radius_km: state.currentRadiusKm.toString(),
      limit: "500",
    });

    if (sources.length > 0) {
      params.set("sources", sources.join(","));
    }
    if (hasPhoto) {
      params.set("has_photo", "true");
    }

    try {
      let syncedLive = false;
      if (syncOnline) {
        try {
          const syncRes = await fetch("/api/sync-zone", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              lat,
              lon,
              radius_km: state.currentRadiusKm,
            }),
          });
          if (syncRes.ok) {
            const syncData = await syncRes.json();
            syncedLive = Boolean(syncData.synced);
          }
        } catch (syncErr) {
          console.warn("Synchronisation de zone ignorée :", syncErr);
        }
      }

      const res = await fetch(`/api/bookcases?${params.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (syncedLive) {
        data.zone_cached = false;
      }

      renderResults(data, locationLabel);
    } catch (err) {
      console.error("Erreur lors de la recherche :", err);
      itemsContainer.textContent = "";
      const emptyState = document.createElement("div");
      emptyState.className = "empty-state";
      const icon = document.createElement("div");
      icon.className = "empty-icon";
      icon.textContent = "⚠️";
      const title = document.createElement("h3");
      title.textContent = "Erreur de recherche";
      const msg = document.createElement("p");
      msg.textContent =
        "Impossible de récupérer les boîtes à livres pour cette zone. Vérifiez que le serveur est bien démarré.";
      emptyState.append(icon, title, msg);
      itemsContainer.appendChild(emptyState);
      resultsCountEl.textContent = "Erreur de chargement";
    } finally {
      loadingSpinner.style.display = "none";
    }
  }

  // --- 6. Rendu des résultats (Carte + Liste) ---
  function renderResults(data, locationLabel) {
    const { count, center, radius_km, zone_cached, items } = data;

    // Mise à jour de l'en-tête de résultats
    resultsCountEl.textContent = `${count} boîte${count > 1 ? "s" : ""} trouvée${count > 1 ? "s" : ""}`;
    resultsPerimeterEl.textContent = `dans un rayon de ${radius_km} km`;

    // Notification Fair-Use / Cache
    if (!zone_cached && syncOnlineCheckbox.checked) {
      zoneStatusBanner.style.display = "flex";
      zoneStatusBanner.innerHTML = `<span>⚡</span> Zone synchronisée en direct avec les sources distantes (fair-use).`;
    } else {
      zoneStatusBanner.style.display = "none";
    }

    // Réinitialisation de la carte
    markerClusterGroup.clearLayers();
    state.activeMarkerMap.clear();

    if (state.searchCircle) {
      map.removeLayer(state.searchCircle);
    }
    if (state.centerMarker) {
      map.removeLayer(state.centerMarker);
    }

    // Dessin du périmètre circulaire
    state.searchCircle = L.circle([center.lat, center.lon], {
      radius: radius_km * 1000,
      color: "#2563eb",
      fillColor: "#3b82f6",
      fillOpacity: 0.08,
      weight: 2,
      dashArray: "5, 5",
    }).addTo(map);

    // Marqueur du centre de recherche
    const centerIcon = L.divIcon({
      className: "center-search-icon",
      html: `<div style="background-color:#ef4444; width:16px; height:16px; border-radius:50%; border:3px solid #fff; box-shadow:0 0 6px rgba(0,0,0,0.5);"></div>`,
      iconSize: [16, 16],
      iconAnchor: [8, 8],
    });
    state.centerMarker = L.marker([center.lat, center.lon], { icon: centerIcon, title: locationLabel || "Centre de recherche" }).addTo(map);

    // Zoom adapté au rayon avec invalidation de taille garantie
    invalidateMapSize();
    map.fitBounds(state.searchCircle.getBounds(), { padding: [30, 30] });
    setTimeout(invalidateMapSize, 100);

    // Vider le conteneur de liste
    itemsContainer.textContent = "";

    if (items.length === 0) {
      const emptyState = document.createElement("div");
      emptyState.className = "empty-state";
      const icon = document.createElement("div");
      icon.className = "empty-icon";
      icon.textContent = "🔍";
      const title = document.createElement("h3");
      title.textContent = "Aucune boîte trouvée";
      const msg = document.createElement("p");
      msg.textContent = `Aucune boîte à livres dans ce rayon de ${Number(radius_km)} km. Essayez d'élargir le rayon à 20 ou 50 km, ou réactivez toutes les sources.`;
      emptyState.append(icon, title, msg);
      itemsContainer.appendChild(emptyState);
      return;
    }

    // Création des marqueurs et des cartes
    items.forEach((item) => {
      const isMulti = item.source_count > 1;
      const safeSourceCount = Number.isFinite(Number(item.source_count))
        ? Number(item.source_count)
        : 1;

      // Marqueur Leaflet personnalisé
      const markerIcon = L.divIcon({
        className: "custom-marker-wrapper",
        html: isMulti
          ? '<div class="custom-pin multi" title="Confirmée par plusieurs sources"><span>★</span></div>'
          : '<div class="custom-pin single" title="Source unique"><span>📖</span></div>',
        iconSize: [28, 28],
        iconAnchor: [14, 14],
        popupAnchor: [0, -14],
      });

      const marker = L.marker([item.lat, item.lon], { icon: markerIcon });
      const popupContent = createPopupElement(item, safeSourceCount);
      marker.bindPopup(popupContent, { maxWidth: 320 });

      markerClusterGroup.addLayer(marker);
      state.activeMarkerMap.set(item.id, { marker, item });

      // Carte latérale
      const card = createCardElement(item);
      card.addEventListener("click", () => {
        // Enlever la sélection précédente
        document.querySelectorAll(".bookcase-card.active").forEach((c) => c.classList.remove("active"));
        card.classList.add("active");

        // Centrer et ouvrir le popup
        markerClusterGroup.zoomToShowLayer(marker, () => {
          marker.openPopup();
        });

        // Sur mobile, basculer sur la carte automatiquement
        if (window.innerWidth <= 860) {
          showMapMobile();
        }
      });

      itemsContainer.appendChild(card);
    });
  }

  // --- 7. Création DOM sécurisée des Popups et Cartes (zéro HTML inline / zéro onclick) ---
  function appendSourceBadges(container, sourcesList) {
    (sourcesList || []).forEach((s) => {
      const badge = document.createElement("span");
      const safeKey = String(s || "").replace(/[^a-z0-9_-]/gi, "");
      badge.className = `source-badge badge-${safeKey}`;
      badge.textContent = formatSourceName(s);
      container.appendChild(badge);
    });
  }

  function createPopupElement(item, safeSourceCount) {
    const isMulti = safeSourceCount > 1;
    const distanceFormatted = formatDistance(item.distance_m);
    const safePhotoUrl = sanitizeUrl(item.photo_url || "");
    const hasPhoto = Boolean(safePhotoUrl);
    const safePageUrl = sanitizeUrl(item.photo_source_url || item.source_url || "");
    const photoTitle = item.title || item.address || "";

    const root = document.createElement("div");

    const header = document.createElement("div");
    header.className = "popup-header";
    const titleEl = document.createElement("div");
    titleEl.className = "popup-title";
    titleEl.textContent = item.title || "Boîte à Livres";
    const addrEl = document.createElement("div");
    addrEl.className = "popup-address";
    addrEl.textContent = [item.address, item.postcode, item.city].filter(Boolean).join(", ");
    const distEl = document.createElement("span");
    distEl.className = "popup-distance";
    distEl.textContent = distanceFormatted;
    header.append(titleEl, addrEl, distEl);
    root.appendChild(header);

    if (hasPhoto) {
      const photoContainer = document.createElement("div");
      photoContainer.className = "popup-photo-container";
      photoContainer.title = "Cliquer pour voir la photo en grand";
      photoContainer.addEventListener("click", () => {
        openPhotoModal(safePhotoUrl, photoTitle, safePageUrl);
      });

      const img = document.createElement("img");
      img.src = safePhotoUrl;
      img.alt = `Photo de ${item.title || "boîte"}`;
      img.className = "popup-photo";
      img.loading = "lazy";
      img.addEventListener("error", () => {
        photoContainer.style.display = "none";
      });

      const overlay = document.createElement("div");
      overlay.className = "popup-photo-overlay";
      overlay.textContent = "🔍 Agrandir";

      photoContainer.append(img, overlay);
      root.appendChild(photoContainer);
    }

    if (item.description) {
      const desc = document.createElement("p");
      desc.className = "card-desc";
      desc.textContent = item.description;
      root.appendChild(desc);
    }

    if (item.status) {
      const status = document.createElement("div");
      status.style.cssText = "font-size:0.75rem; color:#b45309; font-weight:600; margin:0.2rem 0;";
      status.textContent = `État : ${item.status}`;
      root.appendChild(status);
    }

    const badges = document.createElement("div");
    badges.className = "popup-badges";
    if (isMulti) {
      const multi = document.createElement("span");
      multi.className = "multi-badge";
      multi.textContent = `★ Recoupée (${safeSourceCount} sources)`;
      badges.appendChild(multi);
    }
    appendSourceBadges(badges, item.sources_list);
    root.appendChild(badges);

    const footer = document.createElement("div");
    footer.className = "popup-footer";
    const navLink = document.createElement("a");
    navLink.href = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(String(item.lat))},${encodeURIComponent(String(item.lon))}`;
    navLink.target = "_blank";
    navLink.rel = "noopener noreferrer";
    navLink.className = "btn-itinerary";
    navLink.textContent = "🧭 Y aller";
    footer.appendChild(navLink);

    if (hasPhoto) {
      const photoBtn = document.createElement("button");
      photoBtn.type = "button";
      photoBtn.className = "btn-photo-popup";
      photoBtn.textContent = "📷 Photo en grand";
      photoBtn.addEventListener("click", () => {
        openPhotoModal(safePhotoUrl, photoTitle, safePageUrl);
      });
      footer.appendChild(photoBtn);
    }
    root.appendChild(footer);

    return root;
  }

  function createCardElement(item) {
    const card = document.createElement("div");
    card.className = "bookcase-card";
    card.id = `card-${item.id}`;

    const safeSourceCount = Number.isFinite(Number(item.source_count))
      ? Number(item.source_count)
      : 1;
    const isMulti = safeSourceCount > 1;
    const distanceFormatted = formatDistance(item.distance_m);
    const safePhotoUrl = sanitizeUrl(item.photo_url || "");
    const safePageUrl = sanitizeUrl(item.photo_source_url || item.source_url || "");
    const photoTitle = item.title || item.address || "";
    const addressLine =
      [item.address, item.postcode, item.city].filter(Boolean).join(", ") ||
      "Emplacement non précisé";

    const top = document.createElement("div");
    top.className = "card-top";
    const titleEl = document.createElement("div");
    titleEl.className = "card-title";
    titleEl.textContent = item.title || "Boîte à Livres";
    const distEl = document.createElement("span");
    distEl.className = "card-distance";
    distEl.textContent = distanceFormatted;
    top.append(titleEl, distEl);
    card.appendChild(top);

    const addrEl = document.createElement("div");
    addrEl.className = "card-address";
    addrEl.textContent = addressLine;
    card.appendChild(addrEl);

    if (item.description) {
      const descEl = document.createElement("div");
      descEl.className = "card-desc";
      descEl.textContent = item.description;
      card.appendChild(descEl);
    }

    const bottom = document.createElement("div");
    bottom.className = "card-bottom";

    const sourcesEl = document.createElement("div");
    sourcesEl.className = "card-sources";
    if (isMulti) {
      const multi = document.createElement("span");
      multi.className = "multi-badge";
      multi.textContent = `★ ${safeSourceCount} sources`;
      sourcesEl.appendChild(multi);
    }
    appendSourceBadges(sourcesEl, item.sources_list);

    const actionsEl = document.createElement("div");
    actionsEl.className = "card-actions";
    if (safePhotoUrl) {
      const thumb = document.createElement("img");
      thumb.src = safePhotoUrl;
      thumb.alt = "Miniature";
      thumb.className = "card-thumbnail";
      thumb.title = "Cliquer pour agrandir";
      thumb.loading = "lazy";
      thumb.addEventListener("error", () => {
        thumb.style.display = "none";
      });
      thumb.addEventListener("click", (e) => {
        e.stopPropagation();
        openPhotoModal(safePhotoUrl, photoTitle, safePageUrl);
      });
      actionsEl.appendChild(thumb);
    }

    bottom.append(sourcesEl, actionsEl);
    card.appendChild(bottom);

    return card;
  }

  // --- 8. Export GeoJSON ---
  exportBtn.addEventListener("click", () => {
    let url = "/api/export.geojson";
    if (state.currentCenter) {
      const [lat, lon] = state.currentCenter;
      url += `?lat=${lat}&lon=${lon}&radius_km=${state.currentRadiusKm}`;
    }
    window.location.href = url;
  });

  // --- 9. Modal Photo ---
  function openPhotoModal(rawUrl, rawTitle, rawPageUrl = "") {
    const url = sanitizeUrl(rawUrl);
    const title = String(rawTitle || "");
    const pageUrl = rawPageUrl ? sanitizeUrl(rawPageUrl) : "";
    if (!url) return;

    modalImg.style.display = "none";
    if (modalSpinner) modalSpinner.style.display = "block";
    modalCaption.textContent = title;

    if (modalDirectImgLink) {
      modalDirectImgLink.href = url;
      modalDirectImgLink.style.display = "inline-flex";
    }

    if (modalSourceLink) {
      if (pageUrl) {
        modalSourceLink.href = pageUrl;
        modalSourceLink.style.display = "inline-flex";
      } else {
        modalSourceLink.style.display = "none";
      }
    }

    modalImg.src = url;
    photoModal.style.display = "flex";

    // Clic sur l'image elle-même : ouverture sécurisée en pleine résolution dans un nouvel onglet
    modalImg.onclick = () => {
      window.open(url, "_blank", "noopener,noreferrer");
    };

    modalImg.onload = () => {
      if (modalSpinner) modalSpinner.style.display = "none";
      modalImg.style.display = "block";
    };
    modalImg.onerror = () => {
      if (modalSpinner) modalSpinner.style.display = "none";
      modalCaption.textContent = `${title} — (Image indisponible ou en cours de chargement)`;
    };
  }

  function closePhotoModal() {
    photoModal.style.display = "none";
    modalImg.src = "";
    modalImg.onclick = null;
    if (modalSpinner) modalSpinner.style.display = "none";
  }

  modalClose.addEventListener("click", closePhotoModal);
  modalBackdrop.addEventListener("click", closePhotoModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && photoModal.style.display === "flex") {
      closePhotoModal();
    }
  });

  // --- 10. Bascule Mobile (Carte / Liste) ---
  function showMapMobile() {
    mainLayout.classList.remove("show-list");
    mainLayout.classList.add("show-map");
    toggleMapBtn.classList.add("active");
    toggleListBtn.classList.remove("active");
    setTimeout(invalidateMapSize, 100);
  }

  function showListMobile() {
    mainLayout.classList.add("show-list");
    mainLayout.classList.remove("show-map");
    toggleListBtn.classList.add("active");
    toggleMapBtn.classList.remove("active");
  }

  toggleMapBtn.addEventListener("click", showMapMobile);
  toggleListBtn.addEventListener("click", showListMobile);

  // --- Utilitaires ---
  function formatDistance(meters) {
    if (meters === undefined || meters === null) return "";
    if (meters < 1000) {
      return `${Math.round(meters)} m`;
    }
    return `${(meters / 1000).toFixed(1).replace(".", ",")} km`;
  }

  function formatSourceName(source) {
    const map = {
      osm: "OSM",
      boites_a_livres_fr: "OSM / Boîtes-à-livres.fr",
      zonelivre: "ZoneLivre",
      lebouquinfrancais: "Le Bouquin Français",
      boitesalivres_com: "Boîtes-à-livres.com",
      nonmarchand: "Non-Marchand",
    };
    return map[source] || source;
  }

  function sanitizeUrl(url) {
    if (!url) return "";
    const trimmed = String(url).trim();
    if (
      trimmed.startsWith("https://") ||
      trimmed.startsWith("http://") ||
      (trimmed.startsWith("/") && !trimmed.startsWith("//"))
    ) {
      return trimmed;
    }
    return "";
  }

  function escapeHtml(str) {
    if (!str) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  // Chargement de la configuration serveur (/api/config), des stats et de la recherche initiale
  async function initApp() {
    try {
      const res = await fetch("/api/config");
      if (res.ok) {
        const cfg = await res.json();
        if (typeof cfg.default_lat === "number" && typeof cfg.default_lon === "number") {
          DEFAULT_LOCATION.lat = cfg.default_lat;
          DEFAULT_LOCATION.lon = cfg.default_lon;
          state.currentCenter = [cfg.default_lat, cfg.default_lon];
        }
        if (cfg.default_label) {
          DEFAULT_LOCATION.label = String(cfg.default_label);
          if (addressInput) addressInput.value = DEFAULT_LOCATION.label;
        }
        if (typeof cfg.default_radius_km === "number") {
          DEFAULT_LOCATION.radiusKm = cfg.default_radius_km;
          state.currentRadiusKm = cfg.default_radius_km;
          if (radiusSelect) {
            const matchOpt = Array.from(radiusSelect.options).find(
              (o) => Number(o.value) === cfg.default_radius_km
            );
            if (matchOpt) radiusSelect.value = matchOpt.value;
          }
        }
      }
    } catch (err) {
      console.warn("Impossible de charger /api/config, utilisation des valeurs par défaut :", err);
    }

    loadGlobalStats();
    triggerSearch(DEFAULT_LOCATION.lat, DEFAULT_LOCATION.lon, DEFAULT_LOCATION.label);
  }

  initApp();
});
