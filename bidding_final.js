
    // ==========================================
    // UNIVERSAL BID APPLICATION
    // Year is configured via BID_CONFIG.js
    // Admin can switch years via URL: ?bidYear=2027
    // ==========================================

    // Firebase Realtime Database - 50,000 reads/day FREE, resets daily!
    // FIREBASE_URL now comes from BID_CONFIG
    const FIREBASE_URL = (typeof BID_CONFIG !== 'undefined')
        ? BID_CONFIG.getFirebaseUrl()
        : 'https://bid2026-58308-default-rtdb.firebaseio.com';

    let confirmations = {};
    let bidHistory = {};        // Stores history arrays for each person: { "g1-1": [{line: "42", timestamp: "..."}, ...], ... }
    let rollbackStack = [];     // Stores rollback snapshots for multi-level undo
    let showBidHistory = false; // Toggle for showing Prev column
    let liveMode = false;       // Live mode for bid day - faster refresh
    let liveRefreshInterval = null;
    let lastDataHash = '';      // Track data changes for alerts

    const COLOR_MAP = {
        1: '#FFC000',
        2: '#00FFFF',
        3: '#00B0F0',
        4: '#FF0000',
        5: '#FFCCFF',
        6: '#C0C0C0',
        7: '#FFFF00',
        8: '#00FF00',
        9: '#FF66FF',
        99: '#7030A0',
    };
    const LIGHT_TEXT_CODES = [4, 99];

    // Helper function to get color for a dayCode (includes dynamic colors)
    function getColorForCode(dayCode) {
        // Check static COLOR_MAP first
        if (COLOR_MAP[dayCode]) {
            return COLOR_MAP[dayCode];
        }
        // Check dynamic colors for new desk codes
        if (typeof window.DYNAMIC_COLOR_MAP !== 'undefined' && window.DYNAMIC_COLOR_MAP[dayCode]) {
            return window.DYNAMIC_COLOR_MAP[dayCode];
        }
        // Default fallback
        return '#ddd';
    }

    // Helper to check if code needs light text
    function needsLightText(dayCode) {
        // Static codes that need light text
        if (LIGHT_TEXT_CODES.includes(dayCode)) {
            return true;
        }
        // Dynamic codes >= 10 might need light text based on color darkness
        // For simplicity, codes 10-15 get light text (darker dynamic colors)
        if (dayCode >= 10 && dayCode <= 15) {
            return true;
        }
        return false;
    }

    // Helper functions for composite line keys (e.g., "5-SSOM", "3-SOM")
    function parseLineKey(compositeKey) {
        if (typeof PatternLoader !== 'undefined' && PatternLoader.parseCompositeKey) {
            return PatternLoader.parseCompositeKey(compositeKey);
        }
        // Fallback parser
        const match = String(compositeKey).match(/^(\d+)-(\w+)$/);
        if (match) {
            return { number: match[1], type: match[2] };
        }
        return { number: String(compositeKey), type: 'SOM' };
    }

    function createLineKey(number, type) {
        if (typeof PatternLoader !== 'undefined' && PatternLoader.createCompositeKey) {
            return PatternLoader.createCompositeKey(number, type);
        }
        return `${number}-${type}`;
    }

    // Resolve a line number input to the correct composite key based on bidder's group
    function resolveLineKey(inputNumber, bidderKey) {
        const num = String(inputNumber).replace(/[^0-9]/g, '');
        if (!num) return null;

        // Determine if bidder is SSOM or SOM based on their key prefix
        const isSSOM = bidderKey.startsWith('g1-');
        const lineType = isSSOM ? 'SSOM' : 'SOM';

        return createLineKey(num, lineType);
    }

    // Get display number from a line object or composite key
    function getDisplayNumber(line) {
        if (typeof line === 'object' && line.lineNumber) {
            return line.lineNumber;
        }
        if (typeof line === 'string') {
            return parseLineKey(line).number;
        }
        return String(line);
    }

    // HOLIDAYS - Dynamically generated based on bid year
    // Will be populated by bid_app_init.js from ALL_HOLIDAYS_DATA
    // Fallback to 2026-2027 if BID_CONFIG not available
    let HOLIDAYS = (typeof window.HOLIDAYS !== 'undefined') ? window.HOLIDAYS : {
        '2026-4-5': 'EAST1',
        '2026-5-10': 'MOM',
        '2026-5-25': 'MEMOR',
        '2026-6-21': 'DAD',
        '2026-7-4': '4TH',
        '2026-9-7': 'LABOR',
        '2026-11-26': 'THX',
        '2026-12-25': 'XMAS',
        '2027-1-1': 'NYD',
        '2027-2-14': 'SUPER',
        '2027-3-17': 'STPAT',
        '2027-3-28': 'EAST2',
    };

    // ALL_LINES_CALENDAR loaded from all_lines_calendar.js

    // Seniority lists - loaded dynamically from Firebase (no hardcoded fallback)
    let GROUP1 = [];
    let GROUP2 = [];
    
    // Load seniority from Firebase (called before anything else)
    async function loadSeniorityLists() {
        // Use dynamic seniority path based on bid year
        const seniorityPath = (typeof BidYearIntegration !== 'undefined')
            ? BidYearIntegration.getSeniorityPath()
            : '/seniority.json';

        try {
            const response = await fetch(`${FIREBASE_URL}${seniorityPath}`);
            if (response.ok) {
                const data = await response.json();

                // Check if seniority was explicitly cleared by admin
                if (data && data.cleared === true) {
                    GROUP1 = [];
                    GROUP2 = [];
                    console.log('Seniority was cleared - waiting for new upload via Seniority Compiler');
                    return;
                }

                if (data && data.GROUP1 && data.GROUP1.length > 0) {
                    GROUP1 = data.GROUP1;
                    GROUP2 = data.GROUP2 || [];
                    console.log(`Loaded seniority from Firebase: SSOM=${GROUP1.length}, SOM=${GROUP2.length}`);
                    return;
                }
            }
        } catch (err) {
            console.error('Failed to load seniority from Firebase:', err);
        }
        // No fallback - seniority must be uploaded via Seniority Compiler
        console.log('No seniority data found for this bid year - upload via Seniority Compiler');
    }

    // Helper function to get name from key (e.g., "g2-1" -> "BIRD, DAN")
    function getNameFromKey(key) {
        const parts = key.split('-');
        const prefix = parts[0];
        const nbr = parseInt(parts[1]);
        const group = prefix === 'g1' ? GROUP1 : GROUP2;
        const person = group.find(p => p.nbr === nbr);
        return person ? person.name : '';
    }

    // ANNUAL_BID - Loaded dynamically from patterns.json via PatternLoader
    // Uses window.ANNUAL_BID if already loaded, empty array as placeholder
    let ANNUAL_BID = window.ANNUAL_BID || [];

    let assignments = {};
    let isAdmin = false;
    let refreshInterval = null;
    let currentCalendarLine = null;

    document.addEventListener('DOMContentLoaded', async () => {
        // Settle the bid year BEFORE any year-specific read. Without this, the
        // first loads used the built-in fallback year instead of the active year
        // (or an admin's ?bidYear= choice) and could mix or overwrite years.
        if (typeof BID_CONFIG !== 'undefined' && BID_CONFIG.ensureReady) {
            await BID_CONFIG.ensureReady();
        }

        // Start cloud data loading FIRST (doesn't depend on settings)
        console.log('[BidApp] Starting parallel data loading...');
        var cloudPromise = initCloud();

        // Load settings (needed before patterns)
        try {
            await Promise.all([
                loadColorSettings(),
                loadCustomGroups(),
                loadGroupLabels(),
                loadDeskAssignments()
            ]);
        } catch (err) {
            console.warn('[BidApp] Some settings failed:', err);
        }

        // Apply desk assignments to PatternLoader
        if (typeof PatternLoader !== 'undefined' && PatternLoader.setCustomAssignments) {
            PatternLoader.setCustomAssignments(deskAssignments);
        }

        // Load patterns (cloud data still loading in background)
        var patternPromise = null;

        if (typeof PatternLoader !== 'undefined' && (!window.ANNUAL_BID || window.ANNUAL_BID.length === 0)) {
            console.log('[BidApp] Loading patterns...');
            patternPromise = PatternLoader.load('patterns.json');
        }

        // Wait for both to complete
        try {
            if (patternPromise) {
                await patternPromise;
                ANNUAL_BID = window.ANNUAL_BID;
                console.log(`[BidApp] Loaded ${ANNUAL_BID.length} lines`);

                // CRITICAL: Regenerate calendar AFTER patterns load
                if (typeof initializeCalendar === 'function') {
                    initializeCalendar();
                    console.log('[BidApp] Calendar regenerated with seasonal desk support');
                    if (window.SEASONAL_DESKS && window.SEASONAL_DESKS.length > 0) {
                        console.log(`[BidApp] Seasonal desks active: ${window.SEASONAL_DESKS.map(sd => sd.code).join(', ')}`);
                    }
                }
            } else if (window.ANNUAL_BID && window.ANNUAL_BID.length > 0) {
                ANNUAL_BID = window.ANNUAL_BID;
                console.log(`[BidApp] Using pre-loaded ${ANNUAL_BID.length} lines`);

                if (typeof initializeCalendar === 'function' && window.SEASONAL_DESKS && window.SEASONAL_DESKS.length > 0) {
                    initializeCalendar();
                    console.log('[BidApp] Calendar regenerated for pre-loaded patterns with seasonal desks');
                }
            }
        } catch (err) {
            console.error('[BidApp] Failed to load patterns:', err);
        }

        await cloudPromise; // Wait for cloud data

        if (sessionStorage.getItem('polish_bid_admin') === 'true') {
            isAdmin = true;
            enableAdminMode();
        }
        renderAll();

        // Update any year-specific text in the UI
        updateYearSpecificText();

        // Check for line parameter in URL to auto-open calendar
        const urlParams = new URLSearchParams(window.location.search);
        const lineParam = urlParams.get('line');
        if (lineParam) {
            const lineNbr = lineParam;
            const lineExists = ANNUAL_BID.some(line => line.lineNbr === lineNbr);
            if (lineExists) {
                showCalendar(lineNbr);
            }
        }

        // Check for promptAdmin parameter to auto-show password prompt
        const promptAdminParam = urlParams.get('promptAdmin');
        if (promptAdminParam === 'true' && !isAdmin) {
            setTimeout(() => {
                showPasswordModal();
            }, 500);
        }

        // Auto-refresh every 5 minutes for viewers
        if (!isAdmin) {
            refreshInterval = setInterval(loadFromCloud, 300000);
        }

        // Check for active escalation on page load (show banner if active)
        setTimeout(checkEscalationOnLoad, 1500);
    });

    // Handle returning from Your Edit page with a line switch request
    window.addEventListener('pageshow', function(event) {
        const switchToLine = sessionStorage.getItem('switchToLine');
        if (switchToLine) {
            sessionStorage.removeItem('switchToLine');

            // Wait for calendar data to be ready before switching
            function trySwitch(attempts) {
                if (typeof ALL_LINES_CALENDAR !== 'undefined' && ALL_LINES_CALENDAR[switchToLine]) {
                    exportYearOverviewHTML(switchToLine);
                } else if (attempts < 20) {
                    // Retry up to 20 times (2 seconds total)
                    setTimeout(function() { trySwitch(attempts + 1); }, 100);
                } else {
                    console.error('[BidApp] Calendar data not ready for line switch:', switchToLine);
                    alert('Unable to switch lines - please try again from the main page.');
                }
            }

            // Start trying after a brief delay
            setTimeout(function() { trySwitch(0); }, 100);
        }
    });

    // Listen for patterns loaded event to ensure calendar is regenerated with seasonal desks
    window.addEventListener('patternsLoaded', (event) => {
        console.log('[BidApp] Patterns loaded event received:', event.detail);

        // Regenerate calendar to ensure seasonal desk transformations are applied
        if (typeof initializeCalendar === 'function') {
            initializeCalendar();
            console.log('[BidApp] Calendar regenerated via patternsLoaded event');

            // Log seasonal desk info
            if (window.SEASONAL_DESKS && window.SEASONAL_DESKS.length > 0) {
                console.log('[BidApp] Seasonal desks will be transformed:',
                    window.SEASONAL_DESKS.map(sd => `${sd.code} -> ${sd.outsideBecomes} (outside ${sd.activeFrom} to ${sd.activeTo})`));
            }
        }

        // Update ANNUAL_BID reference
        if (window.ANNUAL_BID) {
            ANNUAL_BID = window.ANNUAL_BID;
        }
    });

    // Render holiday subheaders dynamically from HOLIDAY_PATTERN_MAP
    function renderHolidaySubheaders() {
        const container = document.getElementById('holidaySubheaders');
        if (!container) return;

        // Get HOLIDAY_PATTERN_MAP from window (set by bid_app_init.js)
        const holidayMap = (typeof window.HOLIDAY_PATTERN_MAP !== 'undefined') ? window.HOLIDAY_PATTERN_MAP : {};

        if (Object.keys(holidayMap).length === 0) {
            console.warn('[BidApp] No HOLIDAY_PATTERN_MAP available for subheaders');
            return;
        }

        // Group holidays by their pattern day (1-12)
        const holidaysByDay = {};
        Object.entries(holidayMap).forEach(([abbrev, info]) => {
            const day = info.day;
            if (!holidaysByDay[day]) {
                holidaysByDay[day] = [];
            }
            holidaysByDay[day].push(abbrev);
        });

        // Find max number of holidays on any single day to determine row count
        const maxPerDay = Math.max(...Object.values(holidaysByDay).map(arr => arr.length), 0);
        const numRows = Math.max(2, maxPerDay); // At least 2 rows for spacing

        // Build rows
        let html = '';
        for (let row = 0; row < numRows; row++) {
            html += `<div class="lines-holiday-subheader" style="display:grid; grid-template-columns:35px 25px 70px 70px repeat(12,1fr); gap:2px; padding:1px 4px; font-size:9px; color:#e94560; text-align:center;">
                <span style="grid-column:span 4;"></span>`;

            // Add cells for days 1-12
            for (let day = 1; day <= 12; day++) {
                const holidaysOnDay = holidaysByDay[day] || [];
                const holidayForRow = holidaysOnDay[row] || '';
                html += `<span>${holidayForRow}</span>`;
            }

            html += '</div>';
        }

        container.innerHTML = html;
        console.log(`[BidApp] Rendered holiday subheaders with ${Object.keys(holidayMap).length} holidays`);
    }

    // Build the header legend from the bid year's own holiday table
    // (was hard-coded to 2026-2027 pattern days)
    function renderHolidayLegend() {
        const box = document.getElementById('holidayLegendItems');
        if (!box || typeof ALL_HOLIDAYS_DATA === 'undefined') return;
        const bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : new Date().getFullYear();
        const title = document.getElementById('holidayLegendTitle');
        if (title) title.textContent = `${bidYear}-${bidYear + 1} Holidays`;
        const yearData = ALL_HOLIDAYS_DATA[`${bidYear}-${bidYear + 1}`];
        if (!yearData || !yearData.holidays) {
            box.innerHTML = '<div class="legend-item"><span>No holiday data for this bid year</span></div>';
            return;
        }
        const shortNames = {
            SUPER: 'Super Bowl', EAST1: 'Easter 1', EAST2: 'Easter 2', STPAT: "St. Patrick's",
            LABOR: 'Labor', MOM: 'Mom', XMAS: 'Xmas', MEMOR: 'Memorial', DAD: "Father's Day",
            '4TH': 'July 4th', NYD: 'NYD', THX: 'Thanksgiving'
        };
        const byDay = {};
        yearData.holidays.forEach(h => {
            let label = shortNames[h.abbrev] || h.name;
            if (h.abbrev === 'SUPER') {
                const p = h.date.split('-');
                label += ` (${p[1]}/${p[2]}/${p[0]})`;
            }
            (byDay[h.patternDay] = byDay[h.patternDay] || []).push(label);
        });
        box.innerHTML = Object.keys(byDay).map(Number).sort((a, b) => a - b).map(d =>
            `<div class="legend-item"><span class="legend-code">Pattern day ${d}</span><span>${byDay[d].join(', ')}</span></div>`
        ).join('');
    }

    // Fill season notes in the desk legend (e.g. DVT) from this year's pattern file
    function renderDeskLegendSeasons() {
        const fmt = s => { const p = s.split('-').map(Number); return ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][p[1]-1] + ' ' + p[2]; };
        document.querySelectorAll('[data-season-desk]').forEach(el => {
            const desk = el.getAttribute('data-season-desk');
            const sd = (window.SEASONAL_DESKS || []).find(x => x.code && x.code.slice(-desk.length) === desk);
            el.textContent = sd ? `(${fmt(sd.activeFrom)} - ${fmt(sd.activeTo)}; ${sd.outsideBecomes === 'XX' ? 'relief' : sd.outsideBecomes} rest of year)` : '';
        });
    }

    // Update year-specific text in the UI
    function updateYearSpecificText() {
        renderHolidayLegend();
        renderDeskLegendSeasons();
        const bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;
        const bidYearShort = String(bidYear).slice(-2);
        const nextYearShort = String(bidYear + 1).slice(-2);
        const dateRangeText = `Apr 1, ${bidYear} - Mar 31, ${bidYear + 1}`;

        // Update all elements with year-range data attribute or specific patterns
        document.querySelectorAll('[data-year-range]').forEach(el => {
            el.textContent = `${bidYear}-${bidYear + 1}`;
        });
        document.querySelectorAll('[data-bid-range]').forEach(el => {
            el.textContent = dateRangeText;
        });

        // Update any text containing "Apr 1, 2026 - Mar 31, 2027" pattern
        const textToReplace = [
            { find: /Apr 1, 2026 - Mar 31, 2027/g, replace: dateRangeText },
            { find: /April 1, 2026 - March 31, 2027/g, replace: `April 1, ${bidYear} - March 31, ${bidYear + 1}` },
            { find: /2026-2027 Holidays/g, replace: `${bidYear}-${bidYear + 1} Holidays` }
        ];

        // Find and update specific container elements
        const containers = [
            document.querySelector('.legend-section h4'),
            ...document.querySelectorAll('details p'),
            ...document.querySelectorAll('.modal-content p')
        ].filter(Boolean);

        containers.forEach(el => {
            if (el && el.innerHTML) {
                let html = el.innerHTML;
                textToReplace.forEach(rule => {
                    html = html.replace(rule.find, rule.replace);
                });
                // Also replace just year patterns
                html = html.replace(/2026-27/g, `${bidYearShort}-${nextYearShort}`);
                html = html.replace(/2026-2027/g, `${bidYear}-${bidYear + 1}`);
                el.innerHTML = html;
            }
        });

        // Update legend header specifically
        const legendHeaders = document.querySelectorAll('.legend-section h4');
        legendHeaders.forEach(h4 => {
            if (h4.textContent.includes('Holidays')) {
                h4.textContent = `${bidYear}-${bidYear + 1} Holidays`;
            }
        });
    }

    async function initCloud() {
        // Load seniority and bid data in parallel for faster startup
        await Promise.all([
            loadSeniorityLists(),
            loadFromCloud()
        ]);
    }

    async function loadFromCloud() {
        setSyncStatus('syncing', 'Loading...');

        // Use dynamic Firebase path based on bid year
        const dataPath = (typeof BidYearIntegration !== 'undefined')
            ? BidYearIntegration.getFirebaseDataPath('all')
            : '/bid.json';

        try {
            const response = await fetch(`${FIREBASE_URL}${dataPath}`);

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            const data = await response.json();

            if (data && typeof data === 'object') {
                // Create hash of current data to detect changes
                const newDataHash = JSON.stringify(data.assignments || {});
                const dataChanged = lastDataHash !== '' && lastDataHash !== newDataHash;
                lastDataHash = newDataHash;
                
                assignments = data.assignments || {};
		confirmations = data.confirmations || {};
                bidHistory = data.bidHistory || {};
                rollbackStack = data.rollbackStack || [];
                await loadRebids();
                await loadLeapPicks();
                
                // Backup to localStorage
                saveHistoryToLocal();
                
                renderAll();
                updateUndoRollbackDropdown();
                const time = new Date().toISOString().substr(11, 8) + 'Z';
                setSyncStatus('ok', `Loaded`);
                document.getElementById('lastRefresh').textContent = time;
                
                // Alert on data change (for viewers)
                if (dataChanged && !isAdmin) {
                    showDataChangeAlert();
                }
            } else {
                const time = new Date().toISOString().substr(11, 8) + 'Z';
                setSyncStatus('ok', 'No data yet');
                document.getElementById('lastRefresh').textContent = time;
            }
        } catch (err) {
            console.error('Failed to load from cloud:', err);
            setSyncStatus('error', 'Load failed');
            // Try to load from localStorage backup
            loadHistoryFromLocal();
        }
    }
    
    function saveHistoryToLocal() {
        try {
            localStorage.setItem('polish_bid_history_backup', JSON.stringify({
                bidHistory: bidHistory,
                rollbackStack: rollbackStack,
                timestamp: new Date().toISOString()
            }));
        } catch (e) {
            console.error('Error saving history to localStorage:', e);
        }
    }
    
    function loadHistoryFromLocal() {
        try {
            const stored = localStorage.getItem('polish_bid_history_backup');
            if (stored) {
                const data = JSON.parse(stored);
                bidHistory = data.bidHistory || {};
                rollbackStack = data.rollbackStack || [];
                console.log('Loaded history from localStorage backup');
            }
        } catch (e) {
            console.error('Error loading history from localStorage:', e);
        }
    }
    
    function showDataChangeAlert() {
        // Play sound
        playAlertSound();
        
        // Visual flash
        const flash = document.createElement('div');
        flash.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            bottom: 0;
            background: rgba(78, 204, 163, 0.3);
            pointer-events: none;
            z-index: 9999;
            animation: flashFade 0.5s ease-out forwards;
        `;
        document.body.appendChild(flash);
        setTimeout(() => flash.remove(), 500);
        
        // Show notification banner
        showNotificationBanner('🔔 Bid data updated!');
    }
    
    function playAlertSound() {
        try {
            // Create a simple beep using Web Audio API
            const audioContext = new (window.AudioContext || window.webkitAudioContext)();
            const oscillator = audioContext.createOscillator();
            const gainNode = audioContext.createGain();
            
            oscillator.connect(gainNode);
            gainNode.connect(audioContext.destination);
            
            oscillator.frequency.value = 800;
            oscillator.type = 'sine';
            gainNode.gain.setValueAtTime(0.3, audioContext.currentTime);
            gainNode.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.3);
            
            oscillator.start(audioContext.currentTime);
            oscillator.stop(audioContext.currentTime + 0.3);
        } catch (e) {
            console.log('Could not play alert sound:', e);
        }
    }
    
    function showNotificationBanner(message) {
        // Remove any existing banner
        const existing = document.getElementById('notificationBanner');
        if (existing) existing.remove();
        
        const banner = document.createElement('div');
        banner.id = 'notificationBanner';
        banner.style.cssText = `
            position: fixed;
            top: 60px;
            left: 50%;
            transform: translateX(-50%);
            background: linear-gradient(135deg, #4ecca3 0%, #45b393 100%);
            color: #1a1a2e;
            padding: 12px 24px;
            border-radius: 8px;
            font-weight: bold;
            font-size: 14px;
            z-index: 10000;
            box-shadow: 0 4px 15px rgba(78, 204, 163, 0.4);
            animation: slideDown 0.3s ease-out;
        `;
        banner.textContent = message;
        document.body.appendChild(banner);
        
        setTimeout(() => {
            banner.style.animation = 'slideUp 0.3s ease-in forwards';
            setTimeout(() => banner.remove(), 300);
        }, 3000);
    }

    async function saveToCloud() {
        if (!isAdmin) return;

        // Use dynamic Firebase path based on bid year
        const dataPath = (typeof BidYearIntegration !== 'undefined')
            ? BidYearIntegration.getFirebaseDataPath('all')
            : '/bid.json';

        setSyncStatus('syncing', 'Saving...');
        try {
            await fetch(`${FIREBASE_URL}${dataPath}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    assignments: assignments,
                    confirmations: confirmations,
                    bidHistory: bidHistory,
                    rollbackStack: rollbackStack,
                    lastUpdated: new Date().toISOString()
                })
            });
            const time = new Date().toISOString().substr(11, 8) + 'Z';
            setSyncStatus('ok', `Saved`);
            document.getElementById('lastRefresh').textContent = time;
        } catch (err) {
            console.error('Failed to save to cloud:', err);
            setSyncStatus('error', 'Save failed');
        }
    }

    function setSyncStatus(status, text) {
        const dot = document.getElementById('syncDot');
        const txt = document.getElementById('syncText');
        dot.className = 'sync-dot' + (status === 'syncing' ? ' syncing' : status === 'error' ? ' error' : '');
        txt.textContent = text;
    }

    function saveLocal() {
        localStorage.setItem('polish_bid_assignments_v4', JSON.stringify(assignments));
    }

    function showPasswordModal() {
        document.getElementById('passwordModal').classList.add('show');
        document.getElementById('passwordInput').value = '';
        document.getElementById('passwordError').style.display = 'none';
        document.getElementById('passwordInput').focus();
    }

    function hidePasswordModal() {
        document.getElementById('passwordModal').classList.remove('show');
    }

    async function checkPassword() {
    const input = document.getElementById('passwordInput').value;
    const errorDiv = document.getElementById('passwordError');
    
    // Show loading state
    errorDiv.textContent = 'Checking...';
    errorDiv.style.display = 'block';
    errorDiv.style.color = '#4ecca3';
    
    try {
        // Sign in with Firebase Authentication
        const email = 'chris.delta.occ@gmail.com';
        await firebase.auth().signInWithEmailAndPassword(email, input);
        
        // Success!
        isAdmin = true;
        sessionStorage.setItem('polish_bid_admin', 'true');
        hidePasswordModal();
        enableAdminMode();
        
        // Stop auto-refresh for admin
        if (refreshInterval) {
            clearInterval(refreshInterval);
            refreshInterval = null;
        }
        
        // Clear the password input
        document.getElementById('passwordInput').value = '';
        errorDiv.style.display = 'none';
        
    } catch (error) {
        // Failed - show error
        errorDiv.textContent = 'Incorrect password';
        errorDiv.style.display = 'block';
        errorDiv.style.color = '#e94560';
        console.error('Login error:', error);
    }
}

    function enableAdminMode() {
        document.getElementById('modeIndicator').textContent = 'ADMIN';
        document.getElementById('modeIndicator').className = 'mode-indicator admin';
        document.getElementById('adminBtn').textContent = 'Logout';
        document.getElementById('adminBtn').onclick = logout;
        document.getElementById('clearBtn').disabled = false;
        document.getElementById('ascentBtn').style.display = 'inline-block';
        if (document.getElementById('maySummaryBtn')) {
            document.getElementById('maySummaryBtn').style.display = 'inline-block';
        }
        if (document.getElementById('mayBalanceBtn')) {
            document.getElementById('mayBalanceBtn').style.display = 'inline-block';
        }
        if (document.getElementById('undoBtn')) {
            updateUndoButton();
        }
        if (document.getElementById('auditBtn')) {
            document.getElementById('auditBtn').style.display = 'inline-block';
        }
        if (document.getElementById('undoRollbackContainer')) {
            document.getElementById('undoRollbackContainer').style.display = 'inline-block';
            updateUndoRollbackDropdown();
        }
        // Show admin button row
        if (document.getElementById('adminButtonRow')) {
            document.getElementById('adminButtonRow').style.display = 'block';
        }

        // Initialize admin year selector for universal bid application
        if (typeof AdminYearSelector !== 'undefined') {
            AdminYearSelector.init(true);
        }

        renderAll(); // Re-render to show admin controls in history dropdown
    }

    // Pattern Upload Functions
    function triggerPatternUpload() {
        document.getElementById('patternFileInput').click();
    }

    async function handlePatternUpload(event) {
        const file = event.target.files[0];
        if (!file) return;

        try {
            setSyncStatus('syncing', 'Uploading patterns...');
            const text = await file.text();
            const patternJson = JSON.parse(text);

            // Validate it looks like a pattern file
            if (!patternJson.lines || !Array.isArray(patternJson.lines)) {
                throw new Error('Invalid pattern file: missing "lines" array');
            }

            // Transform and load
            if (typeof PatternLoader !== 'undefined') {
                const transformed = PatternLoader.transform(patternJson);
                window.ANNUAL_BID = transformed;
                ANNUAL_BID = transformed;

                // Store metadata including seasonal desks
                window.PATTERN_METADATA = {
                    bidYear: patternJson.bidYear,
                    groups: patternJson.groups,
                    generatedAt: patternJson.generatedAt,
                    uploadedAt: new Date().toISOString(),
                    fileName: file.name,
                    seasonalDesks: patternJson.seasonalDesks || []
                };

                // Also set SEASONAL_DESKS at window level for calendar generation
                window.SEASONAL_DESKS = patternJson.seasonalDesks || [];
                if (window.SEASONAL_DESKS.length > 0) {
                    console.log(`[PatternUpload] Seasonal desks loaded: ${window.SEASONAL_DESKS.map(sd => sd.code).join(', ')}`);
                }

                // Save to Firebase for persistence (same path every page reads)
                const patternsPath = (typeof PatternLoader !== 'undefined' && PatternLoader.getPatternsPath)
                    ? PatternLoader.getPatternsPath()
                    : BidYearIntegration.getPatternsPath();
                const counts = PatternLoader.summarize ? PatternLoader.summarize(transformed) : {};
                window.PATTERN_METADATA.counts = counts;
                window.PATTERN_METADATA.path = patternsPath;

                const putResp = await fetch(`${FIREBASE_URL}${patternsPath}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        data: transformed,
                        metadata: window.PATTERN_METADATA
                    })
                });
                if (!putResp.ok) {
                    throw new Error(`Firebase rejected the save (HTTP ${putResp.status}). Patterns are NOT saved.`);
                }

                // Read it back to prove it landed
                const checkPath = patternsPath.replace(/\.json$/, '') + '/metadata.json';
                const check = await (await fetch(`${FIREBASE_URL}${checkPath}`)).json();
                if (!check || check.uploadedAt !== window.PATTERN_METADATA.uploadedAt) {
                    throw new Error('Saved, but read-back did not match. Reload and check before balancing.');
                }

                const countText = Object.keys(counts).map(k => `${counts[k]} ${k}`).join(' / ');
                console.log(`[PatternUpload] Saved ${transformed.length} lines (${countText}) to ${patternsPath}`);
                showNotificationBanner(`Patterns SAVED to ${patternsPath}: ${transformed.length} lines (${countText}) from ${file.name}`);
                setSyncStatus('synced', 'Patterns uploaded');

                // Regenerate calendar with new patterns
                if (typeof initializeCalendar === 'function') {
                    initializeCalendar();
                    console.log('[PatternUpload] Calendar regenerated');
                }

                // Re-render with new data
                renderAll();
            }
        } catch (err) {
            console.error('[PatternUpload] Error:', err);
            alert('Error uploading patterns: ' + err.message);
            setSyncStatus('error', 'Upload failed');
        }

        // Clear the input so same file can be re-uploaded
        event.target.value = '';
    }

    // Archive Viewer Functions
    async function showArchiveViewer() {
        document.getElementById('archiveModal').classList.add('show');

        // Initialize archive viewer if available
        if (typeof ArchiveViewer !== 'undefined') {
            await ArchiveViewer.init();
            ArchiveViewer.renderYearSelector('archiveViewerContainer');
        } else {
            document.getElementById('archiveViewerContainer').innerHTML =
                '<p style="color:#e94560;">Archive viewer not available.</p>';
        }
    }

    function hideArchiveViewer() {
        document.getElementById('archiveModal').classList.remove('show');
    }

    async function archiveCurrentBidYear() {
        if (!confirm('Archive the current bid year data? This will save a snapshot to the archive.')) {
            return;
        }

        try {
            setSyncStatus('syncing', 'Archiving bid year...');

            if (typeof ArchiveViewer !== 'undefined') {
                const success = await ArchiveViewer.archiveCurrentYear();
                if (success) {
                    const bidYear = (typeof BID_CONFIG !== 'undefined') ? BID_CONFIG.getBidYear() : 2026;
                    showNotificationBanner(`Bid year ${bidYear}-${bidYear + 1} archived successfully!`);
                    setSyncStatus('synced', 'Archived');

                    // Refresh the archive list
                    await ArchiveViewer.loadAvailableYears();
                    ArchiveViewer.renderYearSelector('archiveViewerContainer');
                } else {
                    throw new Error('Archive operation failed');
                }
            } else {
                throw new Error('Archive viewer not available');
            }
        } catch (err) {
            console.error('[Archive] Error:', err);
            alert('Error archiving bid year: ' + err.message);
            setSyncStatus('error', 'Archive failed');
        }
    }

    function logout() {
        isAdmin = false;
        sessionStorage.removeItem('polish_bid_admin');
        // Remove the admin bid-year controls so a regular user can't change years
        if (typeof AdminYearSelector !== 'undefined' && AdminYearSelector.disable) {
            AdminYearSelector.disable();
        }
        document.getElementById('modeIndicator').textContent = 'VIEWER';
        document.getElementById('modeIndicator').className = 'mode-indicator viewer';
        document.getElementById('adminBtn').textContent = 'Admin Login';
        document.getElementById('adminBtn').onclick = showPasswordModal;
        document.getElementById('clearBtn').disabled = true;
        document.getElementById('ascentBtn').style.display = 'none';
        if (document.getElementById('maySummaryBtn')) {
            document.getElementById('maySummaryBtn').style.display = 'none';
        }
        if (document.getElementById('mayBalanceBtn')) {
            document.getElementById('mayBalanceBtn').style.display = 'none';
        }
        if (document.getElementById('undoBtn')) {
            document.getElementById('undoBtn').style.display = 'none';
        }
        if (document.getElementById('auditBtn')) {
            document.getElementById('auditBtn').style.display = 'none';
        }
        if (document.getElementById('undoRollbackContainer')) {
            document.getElementById('undoRollbackContainer').style.display = 'none';
        }
        // Hide admin button row
        if (document.getElementById('adminButtonRow')) {
            document.getElementById('adminButtonRow').style.display = 'none';
        }
        // Turn off live mode if it was on
        if (liveMode) {
            liveMode = false;
            if (liveRefreshInterval) {
                clearInterval(liveRefreshInterval);
                liveRefreshInterval = null;
            }
        }

        // Restart auto-refresh for viewer
        refreshInterval = setInterval(loadFromCloud, 300000);

        renderAll(); // Re-render to hide admin controls in history dropdown
    }

    function renderAll() {
        document.getElementById('group1Title').textContent = `SSOM (${GROUP1.length})`;
        document.getElementById('group2Title').textContent = `SOM (${GROUP2.length})`;
        renderGroup(GROUP1, 'group1List', 'g1');
        renderGroup(GROUP2, 'group2List', 'g2');
        renderAllLines();
        renderHolidaySubheaders();
        updateStats();
        try {
            if (applyLeapPicks()) { /* calendar rebuilt for Leap Year Balance days */ }
            if (isAdmin && rebidsLoaded && (rbCheckFinished() || rebidsDirty)) { rebidsDirty = false; saveRebids(); }
            updateRebidBox();
            rbToolbarButton();
        } catch (e) { console.error('Rebid box:', e); }
    }

    // ===========================================
    // REBIDS: numbered rebids saved for good in Firebase (/bid{Y}/rebids.json)
    // Each rebid keeps, per group, everyone's line (with names) when it started,
    // and when it finished. The rebid box and the full history are built from this.
    // ===========================================
    var REBID_WINDOW_MS = 3 * 24 * 3600 * 1000;   // only used to bring Rebid 1 over from the undo list
    let rebidsData = {};        // { r1: { n, startedAt, groups: { g1|g2: { startNbr, startedAt, before, finishedAt, after } } }, r2: ... }
    let rebidsLoaded = false;   // true once rebids.json has been read (so we never save over it blind)
    let rebidsDirty = false;    // Rebid 1 was brought over from the undo list and still needs saving (admin)

    function rbYear() { return (typeof BID_CONFIG !== 'undefined' && BID_CONFIG.getBidYear) ? BID_CONFIG.getBidYear() : new Date().getFullYear(); }
    // ===== Leap Year Balance (picked on leap_balance.html): load picks, mark them as LYB days off =====
    var LYB_BG = '#0d9488';
    var lybLastJSON = '';
    async function loadLeapPicks() {
        try {
            var r = await fetch(FIREBASE_URL + ((typeof BidYearIntegration !== 'undefined') ? BidYearIntegration.getFirebaseDataPath('leapBalance') : '/bid/leapBalance.json'));
            lybData = r.ok ? await r.json() : null;
            applyLeapPicks();
        } catch (e) { console.warn('Leap Year Balance picks not loaded', e); }
    }
    var lybData = null;
    // A day off only counts while that person still holds that line (a rebid can move people)
    function applyLeapPicks() {
        var lb = lybData, ov = {};
        if (lb && lb.people && lb.picks) Object.keys(lb.picks).forEach(function (k) {
            var p = lb.people[k], pk = lb.picks[k];
            if (!p || !p.line || !pk || !pk.days || assignments[k] !== p.line) return;
            ov[p.line] = ov[p.line] || {};
            pk.days.forEach(function (d) { ov[p.line][d] = true; });
        });
        var j = JSON.stringify(ov);
        if (j !== lybLastJSON) {
            lybLastJSON = j;
            window.LEAP_OVERRIDES = ov;
            if (typeof initializeCalendar === 'function' && typeof ANNUAL_BID !== 'undefined' && ANNUAL_BID && ANNUAL_BID.length) initializeCalendar();
            return true;
        }
        return false;
    }
    function isLeapDay(lineNbr, dateKey) {
        return !!(window.LEAP_OVERRIDES && window.LEAP_OVERRIDES[lineNbr] && window.LEAP_OVERRIDES[lineNbr][dateKey]);
    }

    // A rollback (x) also clears Leap Year Balance picks from that person on down in that group,
    // and closes the balance. A backup file of the balance downloads first.
    async function clearLeapPicksFrom(prefix, nbr) {
        try {
            var base = FIREBASE_URL + BidYearIntegration.getFirebaseDataPath('leapBalance').replace(/\.json$/, '');
            var r = await fetch(base + '.json');
            var lb = r.ok ? await r.json() : null;
            if (!lb || !lb.people) return;
            var hit = Object.keys(lb.people).filter(function (k) {
                return k.split('-')[0] === prefix && lb.people[k].nbr >= nbr && ((lb.picks && lb.picks[k]) || lb.people[k].back);
            });
            if (!hit.length) return;
            var stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            var a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([JSON.stringify({ savedAt: new Date().toISOString(), leapBalance: lb }, null, 1)], { type: 'application/json' }));
            a.download = 'leap_balance_backup_' + rbYear() + '_rollback-' + prefix + '-' + nbr + '_' + stamp + '.json';
            document.body.appendChild(a); a.click(); setTimeout(function () { a.remove(); }, 1500);
            for (var i = 0; i < hit.length; i++) {
                await fetch(base + '/picks/' + hit[i] + '.json', { method: 'DELETE' });
                await fetch(base + '/people/' + hit[i] + '/back.json', { method: 'DELETE' });
            }
            await fetch(base + '/open.json', { method: 'PUT', body: 'false' });
            await loadLeapPicks();
            alert('Leap Year Balance: ' + hit.length + ' pick(s) from #' + nbr + ' on down were cleared, and the balance is now CLOSED.\n\nWhen the rebid is done, open the Leap Balance page, click Refresh list, then Open it again.');
        } catch (e) { console.error('Leap Year Balance reset', e); alert('Could not clear the Leap Year Balance picks (' + e.message + '). Please reset them on the Leap Balance page.'); }
    }

    function rbEsc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
    function isVacantName(name) { return /^\s*\(?\s*vacant\s*\)?\s*$/i.test(String(name || '')); }
    function rbGroup(prefix) { return prefix === 'g1' ? GROUP1 : GROUP2; }
    function rbType(prefix) { return prefix === 'g1' ? 'SSOM' : 'SOM'; }

    function rbNameAt(prefix, nbr) {
        var p = rbGroup(prefix).find(function (x) { return x.nbr === nbr; });
        return p && p.name ? p.name : '#' + nbr;
    }

    function rebidsPath() {
        return (typeof BidYearIntegration !== 'undefined') ? BidYearIntegration.getFirebaseDataPath('rebids') : '/bid/rebids.json';
    }

    async function loadRebids() {
        try {
            var r = await fetch(FIREBASE_URL + rebidsPath());
            if (!r.ok) throw new Error('HTTP ' + r.status);
            rebidsData = (await r.json()) || {};
            rebidsLoaded = true;
        } catch (e) {
            console.error('Rebids: could not load', e);
        }
        rbMigrateRebid1();
    }

    async function saveRebids() {
        if (!isAdmin || !rebidsLoaded) return false;
        try {
            var r = await fetch(FIREBASE_URL + rebidsPath(), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rebidsData) });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return true;
        } catch (e) {
            console.error('Rebids: could not save', e);
            alert('Could not save the rebid history to Firebase (' + e.message + ').\n\nYour bid is fine. Try Refresh, then do it again.');
            return false;
        }
    }

    // Rebids oldest first
    function rbList() {
        return Object.keys(rebidsData || {}).map(function (k) { return rebidsData[k]; })
            .filter(function (r) { return r && r.n && r.groups; })
            .sort(function (a, b) { return a.n - b.n; });
    }
    function rbLatest() { var l = rbList(); return l.length ? l[l.length - 1] : null; }

    // Everyone in a group right now, with names: { n12: { name, line } }
    function rbSnap(prefix) {
        var out = {};
        rbGroup(prefix).forEach(function (p) { out['n' + p.nbr] = { name: p.name || '', line: assignments[prefix + '-' + p.nbr] || '' }; });
        return out;
    }
    function rbSnapNbr(k) { return parseInt(String(k).slice(1), 10); }

    // Find a person's entry in a snapshot: by name first (survives a seniority reshuffle), then by number
    function rbFind(snap, name, nbr) {
        if (!snap) return null;
        if (name && !isVacantName(name)) {
            for (var k in snap) if (snap[k] && snap[k].name === name) return { nbr: rbSnapNbr(k), name: snap[k].name, line: snap[k].line || '' };
        }
        var e = snap['n' + nbr];
        return e ? { nbr: nbr, name: e.name, line: e.line || '' } : null;
    }

    function rbNextUp(prefix, startNbr) {
        var people = rbGroup(prefix).filter(function (p) { return p.nbr >= startNbr; }).sort(function (a, b) { return a.nbr - b.nbr; });
        for (var i = 0; i < people.length; i++) {
            if (!assignments[prefix + '-' + people[i].nbr] && !isVacantName(people[i].name)) return people[i];
        }
        return null;
    }

    // One time: bring Rebid 1 over from the undo list (rollbacks within 3 days of the newest one)
    function rbMigrateRebid1() {
        if (rbList().length) return;
        var stack = Array.isArray(rollbackStack) ? rollbackStack : (rollbackStack ? Object.values(rollbackStack) : []);
        var snaps = stack.filter(function (s) {
            return s && s.type !== 'restore' && typeof s.triggerKey === 'string' && !isNaN(Date.parse(s.timestamp));
        });
        if (!snaps.length) return;
        var t0 = Math.max.apply(null, snaps.map(function (s) { return Date.parse(s.timestamp); }));
        var used = snaps.filter(function (s) { return t0 - Date.parse(s.timestamp) <= REBID_WINDOW_MS; })
            .sort(function (a, b) { return Date.parse(a.timestamp) - Date.parse(b.timestamp); });
        var r1 = { n: 1, startedAt: used[0].timestamp, fromUndoList: true, groups: {} };
        ['g1', 'g2'].forEach(function (prefix) {
            var mine = used.filter(function (s) { return s.triggerKey.split('-')[0] === prefix; });
            if (!mine.length) return;
            var startNbr = Infinity, orig = {};
            mine.forEach(function (s) {
                var n = parseInt(s.triggerKey.split('-')[1], 10);
                if (n < startNbr) startNbr = n;
                var sa = s.savedAssignments || {};
                Object.keys(sa).forEach(function (k) { if (orig[k] === undefined) orig[k] = sa[k]; });
            });
            var before = {};
            rbGroup(prefix).forEach(function (p) {
                var k = prefix + '-' + p.nbr;
                before['n' + p.nbr] = { name: p.name || '', line: (p.nbr < startNbr ? assignments[k] : orig[k]) || '' };
            });
            r1.groups[prefix] = { startNbr: startNbr, startedAt: mine[0].timestamp, before: before };
        });
        rebidsData = { r1: r1 };
        rbCheckFinished();
        rebidsDirty = true;
    }

    // Mark groups finished when everyone from the starting spot down has a line (admin saves it)
    function rbCheckFinished() {
        var changed = false;
        rbList().forEach(function (r) {
            Object.keys(r.groups).forEach(function (prefix) {
                var g = r.groups[prefix];
                if (g.finishedAt || r !== rbLatest()) return;
                if (!rbNextUp(prefix, g.startNbr)) { g.finishedAt = new Date().toISOString(); g.after = rbSnap(prefix); changed = true; }
            });
        });
        return changed;
    }

    // Called by the rollback (×) once the admin says what kind of rollback it is.
    // mode: 'new' = start the next rebid, 'part' = part of the latest rebid, 'fix' = just a correction
    function rbRecordRollback(prefix, nbr, mode) {
        if (mode === 'fix') return null;
        var now = new Date().toISOString();
        var latest = rbLatest();
        if (mode === 'new' || !latest) {
            if (latest) Object.keys(latest.groups).forEach(function (p) {   // close the last one
                var g = latest.groups[p];
                if (!g.finishedAt) { g.finishedAt = now; g.after = rbSnap(p); }
            });
            var n = latest ? latest.n + 1 : 1;
            rebidsData['r' + n] = { n: n, startedAt: now, groups: {} };
            latest = rebidsData['r' + n];
        }
        var g = latest.groups[prefix];
        if (!g) latest.groups[prefix] = { startNbr: nbr, startedAt: now, before: rbSnap(prefix) };
        else {
            if (nbr < g.startNbr) g.startNbr = nbr;
            delete g.finishedAt; delete g.after;   // open again
        }
        return latest;
    }

    // Backup file of the rebid history + the bid, downloaded when a rebid starts
    function rbDownloadBackup(n) {
        try {
            var stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            var blob = new Blob([JSON.stringify({ bidYear: rbYear(), savedAt: new Date().toISOString(), rebids: rebidsData,
                assignments: assignments, confirmations: confirmations, bidHistory: bidHistory, seniority: { GROUP1: GROUP1, GROUP2: GROUP2 } }, null, 1)], { type: 'application/json' });
            var a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = 'rebid' + n + '_backup_' + rbYear() + '_' + stamp + '.json';
            document.body.appendChild(a); a.click();
            setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
        } catch (e) { console.error('Rebid backup', e); }
    }

    // Admin: "what kind of rollback is this?" Calls done(mode) or nothing on Cancel
    function rbAskRollbackKind(prefix, nbr, personName, done) {
        var latest = rbLatest(), old = document.getElementById('rbKindOverlay');
        if (old) old.remove();
        var ov = document.createElement('div');
        ov.id = 'rbKindOverlay';
        ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.65);z-index:10001;display:flex;align-items:center;justify-content:center;';
        var btn = 'display:block;width:100%;text-align:left;padding:10px 12px;margin-top:8px;border:none;border-radius:6px;cursor:pointer;font-size:14px;color:#fff;';
        var inLatest = latest && latest.groups[prefix];
        var opts = '';
        if (latest) opts += '<button data-k="part" style="' + btn + 'background:#b45309;"><b>Part of Rebid ' + latest.n + '</b><br><span style="font-size:11px;">' +
            (inLatest ? 'Adds to Rebid ' + latest.n + (latest.groups[prefix].finishedAt ? ' (opens it again)' : '') : 'Adds ' + rbType(prefix) + ' to Rebid ' + latest.n) + '</span></button>';
        opts += '<button data-k="new" style="' + btn + 'background:#15803d;"><b>Start Rebid ' + (latest ? latest.n + 1 : 1) + '</b><br><span style="font-size:11px;">Saves everyone' + String.fromCharCode(39) + 's current line as the starting point' +
            (latest ? ' and closes Rebid ' + latest.n : '') + '. A backup file downloads.</span></button>';
        opts += '<button data-k="fix" style="' + btn + 'background:#475569;"><b>Just a correction</b><br><span style="font-size:11px;">Not a rebid. The rebid history is not changed.</span></button>';
        ov.innerHTML = '<div style="background:#1a1a2e;color:#eee;border:2px solid #f0a500;border-radius:10px;padding:18px 20px;width:360px;max-width:92vw;font-family:Arial,sans-serif;">' +
            '<h3 style="margin:0 0 4px;color:#f0a500;">&#128260; Rollback from #' + nbr + ' ' + rbEsc(personName) + '</h3>' +
            '<div style="font-size:12px;color:#bbb;">' + rbType(prefix) + ' &middot; What is this rollback for?</div>' + opts +
            '<button data-k="" style="' + btn + 'background:transparent;color:#aaa;text-align:center;">Cancel</button></div>';
        document.body.appendChild(ov);
        ov.addEventListener('click', function (e) {
            var b = e.target.closest('button');
            if (!b && e.target !== ov) return;
            var k = b ? b.getAttribute('data-k') : '';
            ov.remove();
            if (k) done(k);
        });
    }

    // Admin: take the newest rebid out of the history (e.g. its rollback was undone). The rebid
    // before it is opened again if this one closed it. Lines in the bid are not changed.
    function rbRemoveLatest(ask) {
        if (!isAdmin) return false;
        var R = rbLatest();
        if (!R) return false;
        if (ask && !confirm('Remove Rebid ' + R.n + ' from the rebid history?\n\nThis does NOT change anyone' + String.fromCharCode(39) + 's line. ' +
            (R.n > 1 ? 'Rebid ' + (R.n - 1) + ' is opened again where it left off.' : '') + '\nA backup file downloads first.')) return false;
        rbDownloadBackup(R.n + '-removed');
        delete rebidsData['r' + R.n];
        var prev = rbLatest();
        if (prev) Object.keys(prev.groups).forEach(function (p) {
            var g = prev.groups[p];
            if (g.finishedAt && g.finishedAt === R.startedAt) { delete g.finishedAt; delete g.after; }
        });
        saveRebids();
        renderAll();
        return true;
    }

    // Lines that are open now but were taken by people above `person` in a snapshot
    function rbNewLinesSince(snap, prefix, person, onlyFrom) {
        var me = rbFind(snap, person.name, person.nbr);
        if (!me) return null;
        var taken = {};
        Object.keys(assignments).forEach(function (k) { taken[assignments[k]] = true; });
        var out = [];
        Object.keys(snap).forEach(function (k) {
            var e = snap[k], n = rbSnapNbr(k);
            if (!e || !e.line || n >= me.nbr || (onlyFrom && n < onlyFrom) || taken[e.line]) return;
            out.push({ line: e.line, fromName: e.name || '#' + n });
        });
        out.sort(function (a, b) { return (parseInt(getDisplayNumber(a.line), 10) || 0) - (parseInt(getDisplayNumber(b.line), 10) || 0); });
        return out;
    }

    function rebidInfoFor(prefix) {
        var R = rbLatest();
        if (!R || !R.groups[prefix]) return null;
        var G = R.groups[prefix], startNbr = G.startNbr;
        var next = rbNextUp(prefix, startNbr);
        if (!next) return null;   // everyone in this group has rebid
        var orig = {};
        Object.keys(G.before || {}).forEach(function (k) {
            var n = rbSnapNbr(k), e = G.before[k];
            if (n >= startNbr && e && e.line) orig[prefix + '-' + n] = e.line;
        });
        // Every earlier round: the original bid, then the end of each earlier rebid
        var rs = rbList().filter(function (r) { return r.groups[prefix]; }), k = rs.indexOf(R);
        var rounds = [{ label: 'original bid', snap: rs[0].groups[prefix].before }];
        for (var i = 0; i < k; i++) rounds.push({ label: 'Rebid ' + rs[i].n, snap: rs[i].groups[prefix].after || rs[i + 1].groups[prefix].before });
        var byLine = {};
        rounds.forEach(function (rd) {   // later rounds win, so the tag shows the most recent round it was taken in
            (rbNewLinesSince(rd.snap, prefix, next, 0) || []).forEach(function (x) { byLine[x.line] = { line: x.line, fromName: x.fromName, round: rd.label }; });
        });
        var lines = Object.keys(byLine).map(function (l) { return byLine[l]; })
            .sort(function (a, b) { return (parseInt(getDisplayNumber(a.line), 10) || 0) - (parseInt(getDisplayNumber(b.line), 10) || 0); });
        // Also open again: lines someone gave up in an earlier round (or in this rebid) that nobody has taken since,
        // and that were already open to this person before. Their own old lines are left out.
        var snaps = rounds.map(function (r) { return r.snap; }).concat([rbSnap(prefix)]);
        var stepLabel = rounds.slice(1).map(function (r) { return r.label; }).concat(['Rebid ' + R.n]);
        var taken = {}, mine = {}, isNew = {}, also = {};
        Object.keys(assignments).forEach(function (k) { taken[assignments[k]] = true; });
        lines.forEach(function (x) { isNew[x.line] = true; });
        snaps.forEach(function (sn) { var e = rbFind(sn, next.name, next.nbr); if (e && e.line) mine[e.line] = true; });
        for (var si = 0; si + 1 < snaps.length; si++) {
            var nowLine = {};
            Object.keys(snaps[si + 1]).forEach(function (k2) { var e2 = snaps[si + 1][k2]; if (e2 && e2.name && !isVacantName(e2.name)) nowLine[e2.name] = e2.line || ''; });
            Object.keys(snaps[si]).forEach(function (k1) {
                var e1 = snaps[si][k1];
                if (!e1 || !e1.line || isVacantName(e1.name) || taken[e1.line] || isNew[e1.line] || mine[e1.line]) return;
                var nl = nowLine[e1.name];
                if (nl && nl !== e1.line) also[e1.line] = { line: e1.line, fromName: e1.name, round: 'gave up in ' + stepLabel[si] };
            });
        }
        var alsoOpen = Object.keys(also).map(function (l) { return also[l]; })
            .sort(function (a, b) { return (parseInt(getDisplayNumber(a.line), 10) || 0) - (parseInt(getDisplayNumber(b.line), 10) || 0); });
        return { prefix: prefix, type: rbType(prefix), next: next, lines: lines, alsoOpen: alsoOpen, rounds: rounds.map(function (r) { return r.label; }),
            startNbr: startNbr, when: G.startedAt || R.startedAt, orig: orig, rebid: R, before: G.before };
    }

    function rebidBoxCss() {
        if (document.getElementById('rebidBoxCss')) return;
        var st = document.createElement('style');
        st.id = 'rebidBoxCss';
        st.textContent =
            '#rebidBox{position:fixed;z-index:9000;width:330px;max-width:calc(100vw - 16px);background:#1a1a2e;color:#eee;border:2px solid #f0a500;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.55);font-family:Arial,sans-serif;font-size:12px;}' +
            '#rebidBox .rb-head{display:flex;align-items:center;gap:6px;padding:7px 8px 7px 10px;background:#f0a500;color:#1a1a2e;font-weight:bold;font-size:13px;cursor:move;border-radius:7px 7px 0 0;user-select:none;touch-action:none;}' +
            '#rebidBox.rb-min .rb-head{border-radius:7px;}' +
            '#rebidBox .rb-head span{flex:1;white-space:nowrap;}' +
            '#rebidBox .rb-head button{background:#1a1a2e;color:#f0a500;border:none;border-radius:4px;width:24px;height:22px;font-weight:bold;cursor:pointer;font-size:13px;line-height:1;}' +
            '#rebidBox .rb-body{padding:9px 10px 10px;max-height:calc(100vh - 60px);overflow:auto;}' +
            '#rebidBox .rb-h-scroll{max-height:42vh;overflow:auto;}' +
            '#rebidBox.rb-two .rb-h-scroll{max-height:22vh;}' +
            '#rebidBox .rb-hist thead th{position:sticky;top:0;background:#16213e;z-index:1;}' +
            '#rebidBox.rb-min .rb-body{display:none;}' +
            '#rebidBox .rb-intro{color:#bbb;line-height:1.35;margin-bottom:8px;}' +
            '#rebidBox .rb-sec{border-top:1px solid #333;padding-top:8px;margin-top:8px;}' +
            '#rebidBox .rb-next{font-size:13px;margin-bottom:6px;}' +
            '#rebidBox .rb-next b{color:#4ecca3;}' +
            '#rebidBox .rb-type{display:inline-block;background:#16213e;border:1px solid #4ecca3;color:#4ecca3;border-radius:4px;padding:0 5px;font-size:10px;font-weight:bold;margin-right:4px;}' +
            '#rebidBox .rb-lines{display:flex;flex-wrap:wrap;gap:6px;}' +
            '#rebidBox .rb-line{cursor:pointer;border-radius:6px;padding:4px 8px;font-weight:bold;font-size:14px;border:1px solid rgba(255,255,255,.35);text-align:center;min-width:44px;}' +
            '#rebidBox .rb-line small{display:block;font-size:9px;font-weight:normal;opacity:.85;}' +
            '#rebidBox .rb-line:hover{outline:2px solid #fff;}' +
            '#rebidBox .rb-none{color:#ddd;background:#16213e;border-radius:6px;padding:6px 8px;line-height:1.35;}' +
            '#rebidBox .rb-head .rb-histbtn{width:auto;padding:0 7px;font-size:11px;}' +
            '#rebidBox .rb-head .rb-histbtn.on{background:#4ecca3;color:#1a1a2e;}' +
            '#rebidBox .rb-hist{margin-top:8px;background:#16213e;border-radius:6px;padding:6px;}' +
            '#rebidBox .rb-h-title{font-weight:bold;color:#f0a500;}' +
            '#rebidBox .rb-h-sum{color:#aaa;font-size:11px;margin:2px 0 5px;}' +
            '#rebidBox .rb-hist table{width:100%;border-collapse:collapse;font-size:11px;}' +
            '#rebidBox .rb-hist th{color:#888;font-weight:normal;text-align:left;border-bottom:1px solid #333;padding:2px 3px;}' +
            '#rebidBox .rb-hist td{padding:2px 3px;border-bottom:1px solid #222;}' +
            '#rebidBox .rb-h-name{max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}' +
            '#rebidBox .rb-hist a{color:#93c5fd;font-weight:bold;}' +
            '#rebidBox .rb-h-chg td:last-child{color:#f0a500;font-weight:bold;}' +
            '#rebidBox .rb-h-same td:last-child{color:#4ecca3;}' +
            '#rebidBox .rb-h-wait td{color:#888;}' +
            '#rebidBox .rb-h-keep td{color:#6b7280;}' +
            '#rebidBox .rb-h-keep a{color:#6b7280;font-weight:normal;}' +
            '#rebidBox .rb-h-split td{color:#f0a500;font-weight:bold;text-align:center;border-top:1px solid #f0a500;border-bottom:1px solid #f0a500;padding:3px;}' +
            '#rebidBox .rb-h-had{max-width:86px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#ddd;}' +
            '#rebidBox.rb-wide{width:420px;}' +
            '#rebidBox .rb-line small.rb-round{font-size:8px;opacity:.75;font-style:italic;}' +
            '#rebidBox .rb-admin{display:block;margin-top:4px;color:#fca5a5;font-size:11px;}' +
            '#rebidBox .rb-also{margin-top:8px;border:1px dashed #475569;border-radius:6px;padding:6px 7px;}' +
            '#rebidBox .rb-also-t{font-size:11px;font-weight:bold;color:#94a3b8;margin-bottom:4px;}' +
            '#rebidBox .rb-also-t span{font-weight:normal;font-size:10px;}' +
            '#rebidBox .rb-also-list{display:flex;flex-wrap:wrap;gap:4px 10px;}' +
            '#rebidBox .rb-also-line{cursor:pointer;color:#cbd5e1;font-size:11px;}' +
            '#rebidBox .rb-also-line b{display:inline-block;min-width:20px;text-align:center;background:#334155;color:#fff;border-radius:4px;padding:0 4px;margin-right:2px;}' +
            '#rebidBox .rb-also-line i{color:#64748b;font-size:10px;}' +
            '#rebidBox .rb-also-line:hover b{outline:1px solid #fff;}' +
            '#rebidBox .rb-sub{font-size:11px;font-weight:bold;color:#f0a500;margin:6px 0 4px;}' +
            '#rebidBox .rb-foot{color:#888;font-size:11px;margin-top:6px;line-height:1.3;}';
        document.head.appendChild(st);
    }

    function updateRebidBox() {
        if (typeof GROUP1 === 'undefined' || typeof ANNUAL_BID === 'undefined') return;
        var infos = [rebidInfoFor('g1'), rebidInfoFor('g2')].filter(function (x) { return x; });
        var box = document.getElementById('rebidBox');
        if (!infos.length) { if (box) box.remove(); return; }
        rebidBoxCss();
        var isNew = !box;
        if (isNew) {
            box = document.createElement('div');
            box.id = 'rebidBox';
            document.body.appendChild(box);
        }
        var byKey = {};
        ANNUAL_BID.forEach(function (l) { byKey[l.lineNbr] = l; });
        var started = new Date(infos.map(function (i) { return i.when; }).sort()[0]);
        var rn = infos[0].rebid.n;
        var chips = function (inf, list) {
            return '<div class="rb-lines">' + list.map(function (x) {
                var l = byKey[x.line] || {};
                var bg = l.lineColorCode !== undefined ? getColorForCode(l.lineColorCode) : '#16213e';
                var fg = l.lineColorCode !== undefined && !needsLightText(l.lineColorCode) ? '#000' : '#fff';
                return '<div class="rb-line" data-rb-line="' + rbEsc(x.line) + '" style="background:' + bg + ';color:' + fg + ';" title="' + rbEsc(l.lineDesc || '') + '">' +
                    rbEsc(getDisplayNumber(x.line)) + '<small>was ' + rbEsc(x.fromName) + '</small>' + (x.round ? '<small class="rb-round">' + rbEsc(x.round) + '</small>' : '') + '</div>';
            }).join('') + '</div>';
        };
        var html = '<div class="rb-head" id="rebidBoxHead"><span>&#128260; Rebid: newly open lines</span>' +
            '<button type="button" id="rebidBoxHist" class="rb-histbtn' + (rbHistOn() ? ' on' : '') + '" title="Show what changed from the previous bid">&#128220; History</button>' +
            '<button type="button" id="rebidBoxMin" title="Shrink or open this box">' + (rbIsMin() ? '+' : '&ndash;') + '</button></div>' +
            '<div class="rb-body"><div class="rb-intro"><b>Rebid ' + rn + '</b> started ' + started.toLocaleDateString() + '. ' +
            'These lines are open now but were <b>already taken</b> when the person up next bid before. Click a line to see it. ' +
            '<a href="#" id="rebidFullLink" style="color:#93c5fd;white-space:nowrap;">Full rebid history &#8599;</a>' +
            (isAdmin ? '<a href="#" id="rebidRemoveLink" class="rb-admin">Admin: remove Rebid ' + rn + ' from the history&hellip;</a>' : '') + '</div>';
        infos.forEach(function (inf) {
            var who = '#' + inf.next.nbr + ' ' + rbEsc(inf.next.name);
            html += '<div class="rb-sec" data-rb-group="' + inf.prefix + '"><div class="rb-next"><span class="rb-type">' + inf.type + '</span>Up next: <b>' + who + '</b></div>';
            var nm = rbEsc(inf.next.name);
            var none = function (since) { return '<div class="rb-none">No new lines for ' + nm + ' since ' + since + '.</div>'; };
            var roundsTxt = inf.rounds.length > 1 ? 'in the ' + inf.rounds.slice(0, -1).join(', ') + ' or ' + inf.rounds[inf.rounds.length - 1] : 'in the ' + inf.rounds[0];
            if (inf.lines.length) {
                html += '<div class="rb-sub">Not available to ' + nm + ' before this rebid</div>' + chips(inf, inf.lines) +
                    '<div class="rb-foot">Each line shows who had it, and the round it was taken in. Every other open ' + inf.type + ' line was already open to ' + nm + ' ' +
                    (inf.rounds.length > 1 ? 'in every earlier round' : 'before') + '.</div>';
            } else {
                html += '<div class="rb-none">No new lines for ' + nm + '. Every open ' + inf.type + ' line was already open to them ' + roundsTxt + '.</div>';
            }
            if (inf.alsoOpen && inf.alsoOpen.length) {
                html += '<div class="rb-also"><div class="rb-also-t">Also open again <span>(given up by someone earlier, and already open to ' + nm + ' before)</span></div>' +
                    '<div class="rb-also-list">' + inf.alsoOpen.map(function (x) {
                        return '<span class="rb-also-line" data-rb-line="' + rbEsc(x.line) + '" title="' + rbEsc(x.fromName + ' ' + x.round) + '"><b>' + rbEsc(getDisplayNumber(x.line)) + '</b> ' +
                            rbEsc(x.fromName) + ' <i>' + rbEsc(x.round) + '</i></span>';
                    }).join('') + '</div></div>';
            }
            if (rbHistOn()) html += rbHistoryHTML(inf);
            html += '</div>';
        });
        html += '</div>';
        box.innerHTML = html;
        box.classList.toggle('rb-min', rbIsMin());
        box.classList.toggle('rb-wide', rbHistOn());
        box.classList.toggle('rb-two', infos.length > 1);
        var sc = box.querySelectorAll('.rb-h-scroll');
        for (var q = 0; q < sc.length; q++) {   // keep each list where it was scrolled to
            var g = sc[q].closest('[data-rb-group]').getAttribute('data-rb-group');
            if (rbScrollPos[g]) sc[q].scrollTop = rbScrollPos[g];
            sc[q].onscroll = function () { rbScrollPos[this.closest('[data-rb-group]').getAttribute('data-rb-group')] = this.scrollTop; };
        }
        if (isNew) rbPlace(box); else rbClamp(box);
        rbWire(box);
    }

    function rbHistOn() { try { return localStorage.getItem('polish_bid_rebid_hist') === '1'; } catch (e) { return false; } }

    // Everyone in the rebid: the line they had before, and what they have now
    function rbHistoryHTML(inf) {
        var keys = Object.keys(inf.orig).filter(function (k) { return k.split('-')[0] === inf.prefix; })
            .sort(function (a, b) { return parseInt(a.split('-')[1], 10) - parseInt(b.split('-')[1], 10); });
        // Who had each line in the previous bid (people in the rebid, plus everyone above who kept theirs)
        var group = inf.prefix === 'g1' ? GROUP1 : GROUP2;
        var owner = {};
        Object.keys(inf.before || {}).forEach(function (k) { var e = inf.before[k]; if (e && e.line) owner[e.line] = e.name || '#' + rbSnapNbr(k); });
        var lineCell = function (l) { return l ? '<a href="#" data-rb-line="' + rbEsc(l) + '">' + rbEsc(getDisplayNumber(l)) + '</a>' : '&mdash;'; };
        // Not in the rebid: everyone above the starting spot keeps the line they had
        var above = group.filter(function (p) { return p.nbr < inf.startNbr; }).sort(function (a, b) { return a.nbr - b.nbr; });
        var rowsAbove = above.map(function (p) {
            var l = assignments[inf.prefix + '-' + p.nbr];
            return '<tr class="rb-h-keep"><td>' + p.nbr + '</td><td class="rb-h-name">' + rbEsc(p.name) + '</td><td>' + (l ? rbEsc(getDisplayNumber(l)) : '&mdash;') +
                '</td><td>' + lineCell(l) + '</td><td></td><td>kept</td></tr>';
        }).join('');
        var changed = 0, same = 0, waiting = 0;
        var rows = keys.map(function (k) {
            var nbr = parseInt(k.split('-')[1], 10), name = rbNameAt(inf.prefix, nbr);
            var before = inf.orig[k], now = assignments[k], st, cls, had = '';
            if (isVacantName(name)) { st = 'vacant'; cls = 'rb-h-wait'; }
            else if (!now) { st = nbr === inf.next.nbr ? 'up next' : 'not yet'; cls = 'rb-h-wait'; waiting++; }
            else if (now === before) { st = 'same'; cls = 'rb-h-same'; same++; }
            else {
                st = 'changed'; cls = 'rb-h-chg'; changed++;
                had = owner[now] !== undefined ? rbEsc(owner[now]) : '<i>open</i>';
            }
            return '<tr class="' + cls + '"><td>' + nbr + '</td><td class="rb-h-name">' + rbEsc(name) + '</td><td>' + rbEsc(getDisplayNumber(before)) +
                '</td><td>' + lineCell(now) + '</td><td class="rb-h-had">' + had + '</td><td>' + st + '</td></tr>';
        }).join('');
        return '<div class="rb-hist"><div class="rb-h-title">' + inf.type + ' changes in Rebid ' + inf.rebid.n + '</div>' +
            '<div class="rb-h-sum">' + changed + ' changed &middot; ' + same + ' same &middot; ' + waiting + ' still to pick' +
            (above.length ? ' &middot; #1&ndash;' + (inf.startNbr - 1) + ' not in the rebid' : '') + '</div>' +
            '<div class="rb-h-scroll"><table><thead><tr><th>#</th><th>Name</th><th title="Line when Rebid ' + inf.rebid.n + ' started">Before</th><th>Now</th><th title="Who had the new line when Rebid ' + inf.rebid.n + ' started">Was</th><th></th></tr></thead><tbody>' +
            rowsAbove +
            (above.length ? '<tr class="rb-h-split"><td colspan="6">Rebid ' + inf.rebid.n + ' starts at #' + inf.startNbr + '</td></tr>' : '') +
            rows + '</tbody></table></div></div>';
    }

    var rbScrollPos = {};

    function rbIsMin() { try { return localStorage.getItem('polish_bid_rebid_min') === '1'; } catch (e) { return false; } }

    function rbPlace(box) {
        var pos = null;
        try { pos = JSON.parse(localStorage.getItem('polish_bid_rebid_pos') || 'null'); } catch (e) {}
        var w = box.offsetWidth || 290, h = box.offsetHeight || 120;
        var x = pos ? pos.x : window.innerWidth - w - 16, y = pos ? pos.y : window.innerHeight - h - 16;
        box.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 4)) + 'px';
        box.style.top = Math.max(4, Math.min(y, window.innerHeight - 40)) + 'px';
        rbClamp(box);
    }

    // Keep the whole box on screen when its contents grow
    function rbClamp(box) {
        var r = box.getBoundingClientRect();
        if (r.bottom > window.innerHeight - 4) box.style.top = Math.max(4, window.innerHeight - r.height - 4) + 'px';
        if (r.right > window.innerWidth - 4) box.style.left = Math.max(4, window.innerWidth - r.width - 4) + 'px';
    }

    function rbWire(box) {
        box.querySelector('#rebidBoxMin').onclick = function (e) {
            e.stopPropagation();
            var min = !rbIsMin();
            try { localStorage.setItem('polish_bid_rebid_min', min ? '1' : '0'); } catch (er) {}
            box.classList.toggle('rb-min', min);
            this.innerHTML = min ? '+' : '&ndash;';
            rbPlace(box);
        };
        box.querySelector('#rebidBoxHist').onclick = function (e) {
            e.stopPropagation();
            try { localStorage.setItem('polish_bid_rebid_hist', rbHistOn() ? '0' : '1'); localStorage.setItem('polish_bid_rebid_min', '0'); } catch (er) {}
            updateRebidBox();
        };
        var fl = box.querySelector('#rebidFullLink');
        if (fl) fl.onclick = function (e) { e.preventDefault(); openRebidFullHistory(); };
        var rl = box.querySelector('#rebidRemoveLink');
        if (rl) rl.onclick = function (e) { e.preventDefault(); rbRemoveLatest(true); };
        var lines = box.querySelectorAll('[data-rb-line]');
        for (var i = 0; i < lines.length; i++) lines[i].onclick = function (ev) { ev.preventDefault(); showCalendar(this.getAttribute('data-rb-line')); };
        var head = box.querySelector('#rebidBoxHead');
        head.onpointerdown = function (e) {
            if (e.target.closest('button')) return;
            var r = box.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
            head.setPointerCapture(e.pointerId);
            head.onpointermove = function (ev) {
                var x = Math.max(4, Math.min(ev.clientX - dx, window.innerWidth - box.offsetWidth - 4));
                var y = Math.max(4, Math.min(ev.clientY - dy, window.innerHeight - 40));
                box.style.left = x + 'px'; box.style.top = y + 'px';
            };
            head.onpointerup = function () {
                head.onpointermove = null; head.onpointerup = null;
                try { localStorage.setItem('polish_bid_rebid_pos', JSON.stringify({ x: parseInt(box.style.left, 10), y: parseInt(box.style.top, 10) })); } catch (er) {}
            };
        };
    }
    window.addEventListener('resize', function () { var b = document.getElementById('rebidBox'); if (b) rbPlace(b); });

    // Full history of every rebid, in a new tab: one column per rebid
    function rbHistoryColumns(prefix) {
        var rs = rbList().filter(function (r) { return r.groups[prefix]; });
        if (!rs.length) return null;
        var latest = rbLatest();
        var cols = [{ label: 'Original bid', sub: '', snap: rs[0].groups[prefix].before, live: false }];
        rs.forEach(function (r, i) {
            var g = r.groups[prefix], live = !g.finishedAt && r === latest;
            var snap = g.finishedAt ? g.after : (live ? rbSnap(prefix) : (rs[i + 1] ? rs[i + 1].groups[prefix].before : rbSnap(prefix)));
            cols.push({ label: live ? 'Rebid ' + r.n + ' (now)' : 'After Rebid ' + r.n,
                sub: 'from #' + g.startNbr + ' &middot; ' + new Date(g.startedAt || r.startedAt).toLocaleDateString() +
                    (g.finishedAt ? ' &ndash; ' + new Date(g.finishedAt).toLocaleDateString() : ' &middot; in progress'),
                snap: snap, live: live, rebid: r, startNbr: g.startNbr });
        });
        return cols;
    }

    function rbHistoryRows(prefix, cols) {
        var rows = [], seen = {};
        rbGroup(prefix).slice().sort(function (a, b) { return a.nbr - b.nbr; }).forEach(function (p) {
            rows.push({ nbr: p.nbr, name: p.name, cells: cols.map(function (c) { return rbFind(c.snap, p.name, p.nbr); }), gone: false });
            seen[p.name] = true;
        });
        // People in an earlier snapshot who are no longer on the seniority list (retired, moved)
        cols.forEach(function (c) {
            Object.keys(c.snap || {}).forEach(function (k) {
                var e = c.snap[k];
                if (!e || !e.name || isVacantName(e.name) || seen[e.name]) return;
                seen[e.name] = true;
                rows.push({ nbr: rbSnapNbr(k), name: e.name, cells: cols.map(function (cc) { return rbFind(cc.snap, e.name, -1); }), gone: true });
            });
        });
        return rows;
    }

    function rbLineStyle(line) {
        var l = (ANNUAL_BID || []).find(function (x) { return x.lineNbr === line; });
        if (!l || l.lineColorCode === undefined) return '';
        return 'background:' + getColorForCode(l.lineColorCode) + ';color:' + (needsLightText(l.lineColorCode) ? '#fff' : '#000') + ';';
    }

    function buildRebidHistoryHTML() {
        var csv = [], body = '';
        var qq = function (v) { v = String(v == null ? '' : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
        ['g1', 'g2'].forEach(function (prefix) {
            var cols = rbHistoryColumns(prefix);
            if (!cols) return;
            var rows = rbHistoryRows(prefix, cols), type = rbType(prefix);
            csv.push([type].join(','));
            csv.push(['#', 'Name'].concat(cols.map(function (c) { return c.label; })).map(qq).join(','));
            var head = '<tr><th>#</th><th>Name</th>' + cols.map(function (c) { return '<th>' + rbEsc(c.label) + (c.sub ? '<div class="sub">' + c.sub + '</div>' : '') + '</th>'; }).join('') + '</tr>';
            var changes = cols.map(function () { return 0; });
            var trs = rows.map(function (row) {
                csv.push([row.gone ? '' : row.nbr, row.name + (row.gone ? ' (no longer on the list)' : '')].concat(row.cells.map(function (e) { return e && e.line ? getDisplayNumber(e.line) : ''; })).map(qq).join(','));
                var tds = row.cells.map(function (e, ci) {
                    var line = e && e.line, prev = ci > 0 ? (row.cells[ci - 1] && row.cells[ci - 1].line) : null;
                    var col = cols[ci], cls = '', note = '';
                    if (ci > 0 && line && line !== prev) {
                        cls = 'chg'; changes[ci]++;
                        var had = Object.keys(cols[ci - 1].snap || {}).map(function (k) { return cols[ci - 1].snap[k]; }).find(function (x) { return x && x.line === line && x.name !== row.name; });
                        note = '<div class="was">was ' + (had ? rbEsc(had.name) : 'open') + '</div>';
                    } else if (ci > 0 && !line && prev) {
                        cls = 'gap';
                        if (!col.live && !row.gone && !isVacantName(row.name) && row.nbr >= col.startNbr) note = '<div class="was">didn' + String.fromCharCode(39) + 't pick</div>';
                    }
                    if (col.live && !line && !row.gone && !isVacantName(row.name) && row.nbr >= col.startNbr) {
                        var nx = rbNextUp(prefix, col.startNbr);
                        note = '<div class="was">' + (nx && nx.nbr === row.nbr ? 'up next' : 'not yet') + '</div>';
                    }
                    return '<td class="' + cls + '">' + (line ? '<span class="ln" style="' + rbLineStyle(line) + '">' + rbEsc(getDisplayNumber(line)) + '</span>' : '&mdash;') + note + '</td>';
                }).join('');
                return '<tr class="' + (row.gone ? 'gone' : '') + '"><td>' + (row.gone ? '' : row.nbr) + '</td><td class="nm">' + rbEsc(row.name) + (row.gone ? ' <i>(no longer on the list)</i>' : '') + '</td>' + tds + '</tr>';
            }).join('');
            var sum = '<tr class="sum"><td></td><td>Lines changed</td>' + changes.map(function (n, ci) { return '<td>' + (ci ? n : '') + '</td>'; }).join('') + '</tr>';
            body += '<h2>' + type + '</h2><div class="wrap"><table><thead>' + head + '</thead><tbody>' + trs + sum + '</tbody></table></div>';
            csv.push('');
        });
        var csvHref = 'data:text/csv;charset=utf-8,' + encodeURIComponent(String.fromCharCode(65279) + csv.join('\r\n'));
        var title = rbYear() + '/' + (rbYear() + 1) + ' Rebid History';
        return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + title + '</title><style>' +
            'body{font-family:Arial,sans-serif;background:#0f172a;color:#e5e7eb;margin:0;padding:16px 20px;}' +
            '.bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:6px;}' +
            '.bar h1{font-size:20px;margin:0 12px 0 0;color:#f0a500;}' +
            '.bar button,.bar a{background:#334155;color:#fff;border:none;border-radius:6px;padding:7px 12px;font-size:13px;font-weight:bold;cursor:pointer;text-decoration:none;}' +
            '.bar .back{background:#2563eb;}.bar .xl{background:#107c41;}' +
            '.note{color:#94a3b8;font-size:12px;margin:4px 0 12px;line-height:1.4;}' +
            'h2{font-size:16px;color:#4ecca3;margin:18px 0 6px;}' +
            '.wrap{overflow:auto;max-height:78vh;border:1px solid #334155;border-radius:8px;}' +
            'table{border-collapse:collapse;font-size:12px;min-width:100%;}' +
            'th{position:sticky;top:0;background:#1e293b;color:#cbd5e1;text-align:center;padding:6px 8px;border-bottom:2px solid #f0a500;z-index:2;white-space:nowrap;}' +
            'th .sub{font-weight:normal;font-size:10px;color:#94a3b8;margin-top:2px;}' +
            'td{padding:4px 8px;border-bottom:1px solid #1e293b;text-align:center;vertical-align:top;}' +
            'td.nm{text-align:left;white-space:nowrap;position:sticky;left:0;background:#0f172a;}' +
            'tr:nth-child(even) td{background:#111c33;}tr:nth-child(even) td.nm{background:#111c33;}' +
            '.ln{display:inline-block;min-width:30px;padding:1px 6px;border-radius:4px;font-weight:bold;}' +
            'td.chg{outline:2px solid #f0a500;outline-offset:-2px;}' +
            '.was{font-size:10px;color:#fbbf24;margin-top:2px;white-space:nowrap;}' +
            'td.gap{color:#64748b;}tr.gone td{color:#64748b;}' +
            'tr.sum td{font-weight:bold;color:#f0a500;border-top:2px solid #334155;}' +
            '@media print{body{background:#fff;color:#000;padding:0;}.bar button,.bar a{display:none;}.wrap{max-height:none;overflow:visible;border:none;}th{position:static;background:#eee;color:#000;}td.nm{position:static;background:#fff!important;}tr:nth-child(even) td{background:#fff;}.note,th .sub{color:#333;}h2{color:#000;}.was{color:#92400e;}tr.sum td{color:#000;}}' +
            '</style></head><body>' +
            '<div class="bar"><h1>&#128260; ' + title + '</h1>' +
            '<button class="back" onclick="window.close()">&larr; Back to the bid</button>' +
            '<button onclick="window.print()">&#128424; Print</button>' +
            '<a class="xl" href="' + csvHref + '" download="Rebid_History_' + rbYear() + '-' + (rbYear() + 1) + '.csv">&#128202; Save for Excel</a></div>' +
            '<div class="note">Each column is a round of bidding: the original bid, then the lines after each rebid. A <b>highlighted</b> cell is a new line in that round, with who had it in the round before. ' +
            'People are matched by name, so this stays right after a seniority reshuffle. Saved ' + new Date().toLocaleString() + '.</div>' +
            (body || '<p>No rebids yet.</p>') + '</body></html>';
    }

    function openRebidFullHistory() {
        var url = URL.createObjectURL(new Blob([buildRebidHistoryHTML()], { type: 'text/html' }));
        var w = window.open(url, '_blank');
        if (!w) location.href = url;
    }

    // "Rebid History" button next to the main History button, once there is a rebid
    function rbToolbarButton() {
        var has = rbList().length > 0, btn = document.getElementById('rebidHistBtn');
        if (!has) { if (btn) btn.remove(); return; }
        if (btn) return;
        var hb = document.getElementById('bidHistoryBtn');
        if (!hb || !hb.parentNode) return;
        btn = document.createElement('button');
        btn.className = 'btn'; btn.id = 'rebidHistBtn';
        btn.style.cssText = 'background:#b45309;color:white;';
        btn.title = 'Every rebid, one column per round, in a new tab';
        btn.innerHTML = '&#128260; Rebid History';
        btn.onclick = openRebidFullHistory;
        hb.parentNode.insertBefore(btn, hb.nextSibling);
    }

    function getLineToBidder() {
        const lineToName = {};
        Object.entries(assignments).forEach(([key, lineNbr]) => {
            const [prefix, nbr] = key.split('-');
            const group = prefix === 'g1' ? GROUP1 : GROUP2;
            const person = group.find(p => p.nbr === parseInt(nbr));
            if (person) lineToName[lineNbr] = person.name;
        });
        return lineToName;
    }

    function renderGroup(group, containerId, prefix) {
        const container = document.getElementById(containerId);
        const withPrevClass = showBidHistory ? ' with-prev' : '';
        
        container.innerHTML = group.map(person => {
            const key = prefix + '-' + person.nbr;
            const assignedLine = assignments[key] || '';
            const history = bidHistory[key] || [];
            // Handle both new format {line, timestamp} and legacy format (just line string)
            const prevEntry = history.length > 0 ? history[0] : null;
            const prevLine = prevEntry ? (typeof prevEntry === 'object' ? prevEntry.line : prevEntry) : '';
            const isConfirmed = confirmations[key] ? true : false;
            const lockIcon = isConfirmed ? ' 🔒' : '';

            if (isAdmin) {
                const deleteBtn = assignedLine ? `<button class="sen-delete" onclick="performRollback('${key}')">&times;</button>` : '<span></span>';
                let prevCol = '';
                if (showBidHistory) {
                    if (prevLine) {
                        // Check if prevLine is now taken (by anyone, including themselves)
                        const takenLines = Object.values(assignments);
                        const isPrevTaken = takenLines.includes(prevLine);
                        const prevStyle = isPrevTaken ? 'text-decoration: line-through; color: #666;' : '';
                        const prevDisplay = getDisplayNumber(prevLine);
                        prevCol = `<div class="prev-col"><div class="prev-cell" onclick="showHistoryDropdown(event, '${key}')" style="${prevStyle}">${prevDisplay}</div></div>`;
                    } else {
                        prevCol = `<div class="prev-col"><div class="prev-cell empty"></div></div>`;
                    }
                }
                
                // Display number only (e.g., "5" not "5-SSOM")
                const displayLine = getDisplayNumber(assignedLine);
                return `
                    <div class="seniority-entry ${assignedLine ? 'assigned' : ''}${withPrevClass}" id="entry-${key}">
                        <div class="sen-nbr">${person.nbr}</div>
                        <div class="sen-name" onclick="sendBidNotification('${person.name}')" style="cursor: pointer; text-decoration: underline;" title="Click to send bid notification">${person.name}${lockIcon}</div>
                        <input type="text"
                               class="sen-input ${assignedLine ? 'filled' : ''}"
                               id="input-${key}"
                               value="${displayLine}"
                               placeholder="—"
                               onchange="assignLine('${key}', this.value)"
                               onkeydown="handleKeyDown(event, '${key}')">
                        ${prevCol}
                        ${deleteBtn}
                    </div>
                `;
            } else {
                const clickHandler = assignedLine ? `onclick="showCalendar('${assignedLine}')" style="cursor:pointer;"` : '';
                let prevCol = '';
                if (showBidHistory) {
                    if (prevLine) {
                        // Check if prevLine is now taken (by anyone, including themselves)
                        const takenLines = Object.values(assignments);
                        const isPrevTaken = takenLines.includes(prevLine);
                        const prevStyle = isPrevTaken ? 'text-decoration: line-through; color: #666;' : '';
                        const prevDisplay = getDisplayNumber(prevLine);
                        prevCol = `<div class="prev-col"><div class="prev-cell" onclick="showHistoryDropdown(event, '${key}')" style="${prevStyle}">${prevDisplay}</div></div>`;
                    } else {
                        prevCol = `<div class="prev-col"><div class="prev-cell empty"></div></div>`;
                    }
                }

                // Display number only (e.g., "5" not "5-SSOM")
                const displayLine = getDisplayNumber(assignedLine);
                return `
                    <div class="seniority-entry ${assignedLine ? 'assigned' : ''}${withPrevClass}" id="entry-${key}">
                        <div class="sen-nbr">${person.nbr}</div>
                        <div class="sen-name">${person.name}${lockIcon}</div>
                        <div class="sen-line-display ${assignedLine ? '' : 'empty'}" ${clickHandler}>${displayLine || '—'}</div>
                        ${prevCol}
                        <span></span>
                    </div>
                `;
            }
        }).join('');
    }

    // ---- Annual work days per line (includes May changes and seasonal desks) ----
    // Shown subtly: under 152 = yellow, 152 = green, over 152 = blue. Every shift is 12 hours.
    var WORK_DAY_TARGET = 152;      // contract: 152 work days per year (12-hour shifts)

    function getLineWorkDays(lineKey) {
        var cal = (typeof ALL_LINES_CALENDAR !== 'undefined' && ALL_LINES_CALENDAR) ? ALL_LINES_CALENDAR[lineKey] : null;
        if (!cal || !cal.days) return null;
        var n = 0;
        for (var d in cal.days) {
            var s = cal.days[d].s;
            if (s && s !== '--' && s !== '-') n++;
        }
        return n;
    }

    function workDaysClass(n) {
        return n < WORK_DAY_TARGET ? 'wd-under' : (n > WORK_DAY_TARGET ? 'wd-over' : 'wd-even');
    }

    function workDaysTitle(n) {
        var diff = n - WORK_DAY_TARGET;
        return n + ' work days' + (diff === 0 ? ' - balanced' : ' - ' + Math.abs(diff) + (diff > 0 ? ' over ' : ' under ') + WORK_DAY_TARGET);
    }

    function workDaysBadge(lineKey) {
        var n = getLineWorkDays(lineKey);
        if (n === null) return '';
        return '<span class="wd-badge ' + workDaysClass(n) + '" data-wd-line="' + lineKey + '">' + n + '</span>';
    }

    // Larger hover card for the work-day numbers: days and hours vs. contract
    function signed(v) { return (v > 0 ? '+' : v < 0 ? '-' : '') + Math.abs(v).toLocaleString('en-US'); }

    function workDaysCardHTML(lineKey) {
        var n = getLineWorkDays(lineKey);
        if (n === null) return '';
        var dDays = n - WORK_DAY_TARGET;
        var cls = workDaysClass(n);
        var num = (typeof getDisplayNumber === 'function') ? getDisplayNumber(lineKey) : lineKey;
        var type = String(lineKey).split('-')[1] || '';
        var diffText = dDays === 0 ? 'Balanced' : signed(dDays) + (Math.abs(dDays) === 1 ? ' day' : ' days');
        return '<div class="wd-card-title">Line ' + num + ' ' + type + '</div>' +
            '<div class="wd-card-big ' + cls + '">' + n + ' work days</div>' +
            '<div class="wd-card-row">Contract: ' + WORK_DAY_TARGET + ' days</div>' +
            '<div class="wd-card-row ' + cls + '">Difference: ' + diffText + '</div>';
    }

    (function setupWorkDaysCard() {
        var card = null;
        function ensure() {
            if (!card) {
                card = document.createElement('div');
                card.id = 'wdCard';
                document.body.appendChild(card);
            }
            return card;
        }
        document.addEventListener('mouseover', function (e) {
            var t = e.target.closest && e.target.closest('[data-wd-line]');
            if (!t) return;
            var html = workDaysCardHTML(t.getAttribute('data-wd-line'));
            if (!html) return;
            var c = ensure();
            c.innerHTML = html;
            c.style.display = 'block';
            var r = t.getBoundingClientRect();
            var left = Math.min(r.right + 10, window.innerWidth - c.offsetWidth - 10);
            var top = Math.min(r.top - 10, window.innerHeight - c.offsetHeight - 10);
            c.style.left = Math.max(10, left) + 'px';
            c.style.top = Math.max(10, top) + 'px';
        });
        document.addEventListener('mouseout', function (e) {
            var t = e.target.closest && e.target.closest('[data-wd-line]');
            if (t && card && !(e.relatedTarget && t.contains(e.relatedTarget))) card.style.display = 'none';
        });
        document.addEventListener('scroll', function () { if (card) card.style.display = 'none'; }, true);
    })();

    // Total holidays in this bid year (was hard-coded as 12; e.g. 2027-2028 has 10)
    function getHolidayTotal() {
        var h = window.HOLIDAYS || (typeof HOLIDAYS !== 'undefined' ? HOLIDAYS : {}) || {};
        return Object.keys(h).length || 12;
    }

    function renderAllLines() {
        var container = document.getElementById('allLinesList');
        var lineToBidder = getLineToBidder();
        var favorites = loadFavorites();
        var showFavsOnly = document.getElementById('favoritesBtn').classList.contains('active');
        var availOnly = isAvailableOnly();
        var shown = 0;

        container.innerHTML = ANNUAL_BID.map(function(line) {
            var lineKey = line.lineNbr;  // Composite key like "5-SSOM"
            var displayNum = line.lineNumber || getDisplayNumber(lineKey);  // Just "5" for display
            var bidder = lineToBidder[lineKey];
            var isTaken = !!bidder;
            var isFavorite = favorites.indexOf(lineKey) !== -1;

            var lineColor = getColorForCode(line.lineColorCode);
            var lineTextColor = needsLightText(line.lineColorCode) ? '#fff' : '#000';

            var dayCells = '';
            for (var i = 0; i < 12; i++) {
                var val = line.days[i] || '-';
                var dayCode = line.dayCodes[i] || 0;
                var dayColor = getColorForCode(dayCode);
                var dayTextColor = needsLightText(dayCode) ? '#fff' : '#000';
                dayCells += '<div class="day-cell" style="background:' + dayColor + '; color:' + dayTextColor + ';">' + val + '</div>';
            }

            var hiddenClass = (showFavsOnly && !isFavorite) ? ' hidden-fav' : '';
            if (availOnly && isTaken) hiddenClass += ' hidden-taken';
            if (!hiddenClass) shown++;
            var favClass = isFavorite ? ' favorite' : '';

            return '<div class="line-row ' + (isTaken ? 'taken' : '') + favClass + hiddenClass + '">' +
                '<div class="line-nbr">' + displayNum + workDaysBadge(lineKey) + '</div>' +
                '<div class="fav-star ' + (isFavorite ? 'active' : 'inactive') + '" onclick="toggleFavorite(\'' + lineKey + '\')">★</div>' +
                '<div class="line-desc line-desc-clickable" style="background:' + lineColor + '; color:' + lineTextColor + ';" onclick="showCalendar(\'' + lineKey + '\')">' + line.lineDesc + '</div>' +
                '<div class="line-bidder ' + (isTaken ? 'taken' : 'available') + '">' + (isTaken && isLineConfirmed(lineKey) ? '🔒 ' : '') + (bidder || 'Available') + '</div>' +
                dayCells +
            '</div>';
        }).join('') + ((showFavsOnly || availOnly) && !shown
            ? '<div class="filter-empty">' + (availOnly && showFavsOnly ? 'None of your favorite lines are still available.' : availOnly ? 'All lines are taken.' : 'No favorite lines yet. Click a star to add one.') + '</div>'
            : '');

        updateFavoriteCount();
        updateAvailableButton();
        // Build My Life results open? keep "Available lines only" up to date as people bid
        const mlr = document.getElementById('myLifeResults');
        if (window.myLifeResults && mlr && mlr.style.display !== 'none') displayMyLifeResults(window.myLifeResults);
    }

    // ---- "Available Only": hide lines that are already taken (remembered in this browser) ----
    function isAvailableOnly() {
        try { return localStorage.getItem('polish_bid_available_only') === '1'; } catch (e) { return false; }
    }
    function updateAvailableButton() {
        var btn = document.getElementById('availableBtn');
        if (!btn) return;
        var lineToBidder = getLineToBidder();
        var avail = ANNUAL_BID.filter(function (l) { return !lineToBidder[l.lineNbr]; }).length;
        var on = isAvailableOnly();
        btn.classList.toggle('active', on);
        btn.style.background = on ? '#e94560' : '#15803d';
        btn.innerHTML = on ? '✅ Show All Lines' : '✅ Available Only (' + avail + ')';
        btn.title = on ? 'Showing only lines nobody has taken yet. Click to show every line.' : 'Hide the lines that are already taken';
    }
    function toggleAvailableOnly() {
        try { localStorage.setItem('polish_bid_available_only', isAvailableOnly() ? '0' : '1'); } catch (e) {}
        renderAllLines();
    }

function isLineConfirmed(lineNbr) {
    for (const [key, assignedLine] of Object.entries(assignments)) {
        if (assignedLine == lineNbr && confirmations[key] === true) {
            return true;
        }
    }
    return false;
}

    function handleKeyDown(event, key) {
        if (event.key === 'Enter') {
            event.preventDefault();
            assignLine(key, event.target.value);
            const inputs = document.querySelectorAll('.sen-input');
            const currentIndex = Array.from(inputs).findIndex(inp => inp.id === 'input-' + key);
            if (currentIndex < inputs.length - 1) {
                inputs[currentIndex + 1].focus();
            }
        }
    }

    function sendBidNotification(personName) {
        // Get clean page URL without admin parameter (viewer link only)
        const baseUrl = window.location.origin + window.location.pathname;

        // Create the message
        const message = `You're up for Pre-Bid, no rush\n\n${baseUrl}`;

        // Encode the message for URL
        const encodedMessage = encodeURIComponent(message);

        // Open SMS app with pre-filled message
        // This will open on phones; on desktop it may open default messaging app
        window.location.href = `sms:?body=${encodedMessage}`;
    }

    function deleteLine(key) {
        if (!isAdmin) return;
        
        // Get person name and line for logging
        var parts = key.split('-');
        var prefix = parts[0];
        var nbr = parseInt(parts[1]);
        var group = prefix === 'g1' ? GROUP1 : GROUP2;
        var person = group.find(function(p) { return p.nbr === nbr; });
        var personName = person ? person.name : key;
        var previousLine = assignments[key];
        
        delete assignments[key];
        delete confirmations[key];
        
        // Log the action
        if (previousLine) {
            logBidAction('REMOVE', personName, previousLine, previousLine);
        }
        
        saveLocal();
        saveToCloud();
        renderAll();
    }

    // ===========================================
    // BID HISTORY & ROLLBACK FUNCTIONS
    // ===========================================
    
    function toggleBidHistoryView() {
        showBidHistory = !showBidHistory;
        updateBidHistoryView();
        renderAll();
    }
    
    function updateBidHistoryView() {
        const btn = document.getElementById('bidHistoryBtn');
        const header = document.getElementById('entryHeader');
        const prevHeaders = document.querySelectorAll('.prev-col-header');
        const mainContainer = document.querySelector('.main-container');
        
        if (showBidHistory) {
            btn.style.background = '#4ecca3';
            btn.textContent = '📜 Bid History ✓';
            header.classList.add('with-prev');
            prevHeaders.forEach(h => h.style.display = 'block');
            if (mainContainer) mainContainer.classList.add('with-history');
        } else {
            btn.style.background = '#ff6b35';
            btn.textContent = '📜 Bid History';
            header.classList.remove('with-prev');
            prevHeaders.forEach(h => h.style.display = 'none');
            if (mainContainer) mainContainer.classList.remove('with-history');
        }
    }
    
    function toggleLiveMode() {
        liveMode = !liveMode;
        const btn = document.getElementById('liveModeBtn');
        
        if (liveMode) {
            btn.style.background = '#e94560';
            btn.style.color = 'white';
            btn.style.border = '1px solid #e94560';
            btn.innerHTML = '🔴 LIVE <span style="font-size:10px;">(10s)</span>';
            btn.style.animation = 'pulse 2s infinite';
            
            // Clear existing refresh interval
            if (refreshInterval) {
                clearInterval(refreshInterval);
                refreshInterval = null;
            }
            
            // Start fast refresh (every 10 seconds)
            liveRefreshInterval = setInterval(loadFromCloud, 10000);
            
            showNotificationBanner('🔴 Live Mode ON - Refreshing every 10 seconds');
        } else {
            btn.style.background = '#16213e';
            btn.style.color = '#4ecca3';
            btn.style.border = '1px solid #4ecca3';
            btn.innerHTML = '🔴 Live Mode';
            btn.style.animation = 'none';
            
            // Clear live refresh
            if (liveRefreshInterval) {
                clearInterval(liveRefreshInterval);
                liveRefreshInterval = null;
            }
            
            // Restore normal refresh for viewers
            if (!isAdmin) {
                refreshInterval = setInterval(loadFromCloud, 300000);
            }
            
            showNotificationBanner('Live Mode OFF - Normal refresh restored');
        }
    }
    
    function performRollback(key) {
        if (!isAdmin) return;
        
        var parts = key.split('-');
        var prefix = parts[0];
        var nbr = parseInt(parts[1]);
        var group = prefix === 'g1' ? GROUP1 : GROUP2;
        var person = group.find(function(p) { return p.nbr === nbr; });
        var personName = person ? person.name : key;
        
        // Count how many people will be affected (this person and all below in same group)
        var affectedCount = 0;
        var affectedNames = [];
        for (var i = nbr; i <= group.length; i++) {
            var checkKey = prefix + '-' + i;
            if (assignments[checkKey]) {
                affectedCount++;
                var p = group.find(function(x) { return x.nbr === i; });
                if (p) affectedNames.push(p.name + ' (Line ' + assignments[checkKey] + ')');
            }
        }
        
        if (affectedCount === 0) {
            alert('No assignments to rollback from this point.');
            return;
        }
        
        var confirmMsg = 'ROLLBACK from ' + personName + '\n\n';
        confirmMsg += 'This will clear ' + affectedCount + ' assignment(s):\n';
        affectedNames.forEach(function(n) { confirmMsg += '• ' + n + '\n'; });
        confirmMsg += '\nAll cleared bids will be saved to history.\nContinue?';
        
        if (!confirm(confirmMsg)) return;
        if (!rebidsLoaded) {
            if (!confirm('The rebid history could not be loaded from Firebase, so this rollback will NOT be added to it.\n\nDo it anyway as a plain correction?')) return;
            doRollback(key, 'fix');
            return;
        }
        rbAskRollbackKind(prefix, nbr, personName, function (mode) { doRollback(key, mode); });
    }

    function doRollback(key, mode) {
        var parts = key.split('-');
        var prefix = parts[0];
        var nbr = parseInt(parts[1]);
        var group = prefix === 'g1' ? GROUP1 : GROUP2;
        var person = group.find(function(p) { return p.nbr === nbr; });
        var personName = person ? person.name : key;
        var affectedCount = 0;
        for (var c = nbr; c <= group.length; c++) if (assignments[prefix + '-' + c]) affectedCount++;

        // Rebid history: save the starting point BEFORE anything is cleared
        var rebid = rbRecordRollback(prefix, nbr, mode);
        if (rebid && mode === 'new') rbDownloadBackup(rebid.n);
        
        var rollbackTimestamp = new Date().toISOString();
        
        // Create rollback snapshot for undo
        var snapshot = {
            timestamp: rollbackTimestamp,
            triggerKey: key,
            triggerName: personName,
            affectedCount: affectedCount,
            savedAssignments: {},
            savedConfirmations: {}
        };
        
        // Perform the rollback - clear from this person down, save to history
        for (var i = nbr; i <= group.length; i++) {
            var clearKey = prefix + '-' + i;
            var currentLine = assignments[clearKey];
            
            if (currentLine) {
                // Save to snapshot for undo
                snapshot.savedAssignments[clearKey] = currentLine;
                if (confirmations[clearKey]) {
                    snapshot.savedConfirmations[clearKey] = confirmations[clearKey];
                }
                
                // Push current line to history WITH TIMESTAMP
                if (!bidHistory[clearKey]) {
                    bidHistory[clearKey] = [];
                }
                bidHistory[clearKey].unshift({
                    line: currentLine,
                    timestamp: rollbackTimestamp
                });
                
                // Keep history manageable (max 20 entries per person)
                if (bidHistory[clearKey].length > 20) {
                    bidHistory[clearKey] = bidHistory[clearKey].slice(0, 20);
                }
                
                // Clear the assignment
                delete assignments[clearKey];
                delete confirmations[clearKey];
                
                // Log action
                var p = group.find(function(x) { return x.nbr === i; });
                logBidAction('ROLLBACK', p ? p.name : clearKey, currentLine, currentLine);
            }
        }
        
        if (rebid) { snapshot.rebidN = rebid.n; snapshot.rebidMode = mode; }
        // Add to rollback stack
        rollbackStack.unshift(snapshot);
        
        // Keep rollback stack manageable (max 50 entries)
        if (rollbackStack.length > 50) {
            rollbackStack = rollbackStack.slice(0, 50);
        }
        
        // Auto-show history view after rollback
        if (!showBidHistory) {
            showBidHistory = true;
            updateBidHistoryView();
        }
        
        saveLocal();
        saveToCloud();
        if (rebid) saveRebids();
        clearLeapPicksFrom(prefix, nbr);
        renderAll();
        updateUndoRollbackDropdown();
    }
    
    function showHistoryDropdown(event, key) {
        event.stopPropagation();
        
        // Close any existing dropdowns
        document.querySelectorAll('.history-dropdown').forEach(d => d.remove());
        
        var history = bidHistory[key] || [];
        if (history.length === 0) return;
        
        var parts = key.split('-');
        var prefix = parts[0];
        var nbr = parseInt(parts[1]);
        var group = prefix === 'g1' ? GROUP1 : GROUP2;
        var person = group.find(function(p) { return p.nbr === nbr; });
        var personName = person ? person.name : key;
        
        // Get all currently taken lines
        var takenLines = Object.values(assignments);
        // Get this person's current line (if any) - their own line shouldn't show as taken
        var currentLine = assignments[key] || '';
        
        var dropdown = document.createElement('div');
        dropdown.className = 'history-dropdown show';
        dropdown.innerHTML = '<div style="color:#ff6b35; font-weight:bold; font-size:11px; margin-bottom:8px; border-bottom:1px solid #ff6b35; padding-bottom:5px;">History for ' + personName + '</div>';
        
        history.forEach(function(entry, index) {
            // Handle both new format {line, timestamp} and legacy format (just line string)
            var line = typeof entry === 'object' ? entry.line : entry;
            var timestamp = typeof entry === 'object' && entry.timestamp ? entry.timestamp : null;
            var timeStr = '';
            if (timestamp) {
                var date = new Date(timestamp);
                timeStr = date.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) + ' ' + date.toLocaleDateString([], {month:'short', day:'numeric'});
            }
            
            // Check if this line is now taken (by anyone, including themselves)
            var isTaken = takenLines.includes(line);
            var strikeStyle = isTaken ? 'text-decoration: line-through; color: #666;' : '';
            
            var item = document.createElement('div');
            item.className = 'history-item';
            
            // Only show action buttons in admin mode
            var actionButtons = isAdmin ? `
                <div class="history-actions">
                    <button class="restore-btn" onclick="restoreFromHistory('${key}', ${index}); event.stopPropagation();">🔄</button>
                    <button class="delete-btn" onclick="deleteFromHistory('${key}', ${index}); event.stopPropagation();">🗑️</button>
                </div>
            ` : '';
            
            var displayNum = getDisplayNumber(line);
            item.innerHTML = `
                <div>
                    <span class="line-num" style="${strikeStyle}">Line ${displayNum}</span>
                    <span class="history-num">#${index + 1}</span>
                    ${timeStr ? `<div style="font-size:9px; color:#888; margin-top:2px;">${timeStr}</div>` : ''}
                </div>
                ${actionButtons}
            `;
            dropdown.appendChild(item);
        });
        
        // Position dropdown
        var cell = event.target;
        var rect = cell.getBoundingClientRect();
        dropdown.style.position = 'fixed';
        dropdown.style.left = rect.left + 'px';
        dropdown.style.top = (rect.bottom + 5) + 'px';
        
        document.body.appendChild(dropdown);
        
        // Close on click outside
        setTimeout(function() {
            document.addEventListener('click', closeHistoryDropdown);
        }, 10);
    }
    
    function closeHistoryDropdown() {
        document.querySelectorAll('.history-dropdown').forEach(d => d.remove());
        document.removeEventListener('click', closeHistoryDropdown);
    }
    
    function restoreFromHistory(key, historyIndex) {
        if (!isAdmin) return;
        
        var history = bidHistory[key] || [];
        if (historyIndex >= history.length) return;
        
        // Handle both new format {line, timestamp} and legacy format (just line string)
        var entry = history[historyIndex];
        var lineToRestore = typeof entry === 'object' ? entry.line : entry;
        
        var parts = key.split('-');
        var prefix = parts[0];
        var nbr = parseInt(parts[1]);
        var group = prefix === 'g1' ? GROUP1 : GROUP2;
        var person = group.find(function(p) { return p.nbr === nbr; });
        var personName = person ? person.name : key;
        
        // Check if line is already taken
        var existingKey = null;
        for (var k in assignments) {
            if (assignments[k] === lineToRestore && k !== key) {
                existingKey = k;
                break;
            }
        }
        
        var displayLineNum = getDisplayNumber(lineToRestore);
        if (existingKey) {
            var eParts = existingKey.split('-');
            var ePrefix = eParts[0];
            var eNbr = parseInt(eParts[1]);
            var eGroup = ePrefix === 'g1' ? GROUP1 : GROUP2;
            var ePerson = eGroup.find(function(p) { return p.nbr === eNbr; });
            alert('Cannot restore: Line ' + displayLineNum + ' is already assigned to ' + (ePerson ? ePerson.name : existingKey));
            closeHistoryDropdown();
            return;
        }

        // Count affected people (this person and all below)
        var affectedCount = 0;
        for (var i = nbr; i <= group.length; i++) {
            var checkKey = prefix + '-' + i;
            var histArr = bidHistory[checkKey] || [];
            if (histArr.length > historyIndex) {
                affectedCount++;
            }
        }

        var confirmMsg = 'RESTORE from history #' + (historyIndex + 1) + ' for ' + personName + '\n\n';
        if (affectedCount > 1) {
            confirmMsg += 'This will also restore ' + (affectedCount - 1) + ' other person(s) below in seniority from the same history point.\n\n';
        }
        confirmMsg += 'Restore Line ' + displayLineNum + ' to ' + personName + '?';
        
        if (!confirm(confirmMsg)) {
            closeHistoryDropdown();
            return;
        }
        
        // Create rollback snapshot for this restore action
        var snapshot = {
            timestamp: new Date().toISOString(),
            triggerKey: key,
            triggerName: personName,
            affectedCount: affectedCount,
            savedAssignments: {},
            savedHistory: {},
            type: 'restore'
        };
        
        // Restore this person and everyone below from the same history index
        for (var i = nbr; i <= group.length; i++) {
            var restoreKey = prefix + '-' + i;
            var histArr = bidHistory[restoreKey] || [];
            
            if (histArr.length > historyIndex) {
                var histEntry = histArr[historyIndex];
                // Handle both new format {line, timestamp} and legacy format (just line string)
                var restoreLine = typeof histEntry === 'object' ? histEntry.line : histEntry;
                
                // Check if this line is available
                var taken = false;
                for (var k in assignments) {
                    if (assignments[k] === restoreLine) {
                        taken = true;
                        break;
                    }
                }
                
                if (!taken) {
                    // Save current state for undo
                    if (assignments[restoreKey]) {
                        snapshot.savedAssignments[restoreKey] = assignments[restoreKey];
                    }
                    snapshot.savedHistory[restoreKey] = histArr.slice();
                    
                    // Restore the assignment
                    assignments[restoreKey] = restoreLine;
                    
                    // Remove from history (this entry and all older ones for this restore point)
                    bidHistory[restoreKey] = histArr.slice(0, historyIndex);
                    
                    var p = group.find(function(x) { return x.nbr === i; });
                    logBidAction('RESTORE', p ? p.name : restoreKey, restoreLine, null);
                }
            }
        }
        
        // Add to rollback stack
        rollbackStack.unshift(snapshot);
        if (rollbackStack.length > 50) {
            rollbackStack = rollbackStack.slice(0, 50);
        }
        
        closeHistoryDropdown();
        saveLocal();
        saveToCloud();
        renderAll();
        updateUndoRollbackDropdown();
    }
    
    function deleteFromHistory(key, historyIndex) {
        if (!isAdmin) return;
        
        var history = bidHistory[key] || [];
        if (historyIndex >= history.length) return;
        
        var entry = history[historyIndex];
        // Handle both new format {line, timestamp} and legacy format (just line string)
        var lineToDelete = typeof entry === 'object' ? entry.line : entry;
        var displayLineNum = getDisplayNumber(lineToDelete);

        if (!confirm('Delete Line ' + displayLineNum + ' from history?')) {
            return;
        }
        
        // Remove from history
        history.splice(historyIndex, 1);
        bidHistory[key] = history;
        
        closeHistoryDropdown();
        saveLocal();
        saveToCloud();
        saveHistoryToLocal();
        renderAll();
    }
    
    function toggleUndoRollbackDropdown() {
        var dropdown = document.getElementById('undoRollbackDropdown');
        dropdown.classList.toggle('show');
        
        if (dropdown.classList.contains('show')) {
            // Check if dropdown goes off screen and adjust position
            setTimeout(function() {
                var rect = dropdown.getBoundingClientRect();
                var container = document.getElementById('undoRollbackContainer');
                var containerRect = container.getBoundingClientRect();
                
                // Reset positioning
                dropdown.style.left = 'auto';
                dropdown.style.right = '0';
                
                // Check if it goes off the right edge
                if (rect.right > window.innerWidth) {
                    dropdown.style.right = '0';
                    dropdown.style.left = 'auto';
                }
                
                // Check if it goes off the left edge
                rect = dropdown.getBoundingClientRect();
                if (rect.left < 0) {
                    dropdown.style.left = '0';
                    dropdown.style.right = 'auto';
                }
            }, 10);
            
            // Close on click outside
            setTimeout(function() {
                document.addEventListener('click', closeUndoRollbackDropdown);
            }, 10);
        }
    }
    
    function closeUndoRollbackDropdown(event) {
        if (event && event.target.closest('.undo-rollback-container')) return;
        var dropdown = document.getElementById('undoRollbackDropdown');
        dropdown.classList.remove('show');
        document.removeEventListener('click', closeUndoRollbackDropdown);
    }
    
    function updateUndoRollbackDropdown() {
        var dropdown = document.getElementById('undoRollbackDropdown');
        if (!dropdown) return;
        
        if (rollbackStack.length === 0) {
            dropdown.innerHTML = '<div class="no-rollbacks">No rollbacks to undo</div>';
            return;
        }
        
        var html = '<div style="color:#f0a500; font-weight:bold; font-size:11px; margin-bottom:8px; border-bottom:1px solid #f0a500; padding-bottom:5px;">Click to undo a rollback</div>';
        
        rollbackStack.forEach(function(snapshot, index) {
            var time = new Date(snapshot.timestamp);
            var timeStr = time.toLocaleTimeString() + ' ' + time.toLocaleDateString();
            var typeLabel = snapshot.type === 'restore' ? 'Restore' : 'Rollback';
            
            html += `
                <div class="rollback-item" onclick="undoRollback(${index})">
                    <div class="rollback-time">${timeStr}</div>
                    <div class="rollback-info">${typeLabel} #${index + 1}: ${snapshot.triggerName}</div>
                    <div class="rollback-details">${snapshot.affectedCount} assignment(s) affected</div>
                </div>
            `;
        });
        
        dropdown.innerHTML = html;
    }
    
    function undoRollback(stackIndex) {
        if (!isAdmin) return;
        if (stackIndex >= rollbackStack.length) return;
        
        var snapshot = rollbackStack[stackIndex];
        var typeLabel = snapshot.type === 'restore' ? 'restore' : 'rollback';
        
        var confirmMsg = 'UNDO ' + typeLabel + ' from ' + new Date(snapshot.timestamp).toLocaleString() + '\n\n';
        confirmMsg += 'Triggered by: ' + snapshot.triggerName + '\n';
        confirmMsg += 'Affected: ' + snapshot.affectedCount + ' assignment(s)\n\n';
        confirmMsg += 'This will restore the state before this ' + typeLabel + '.\nContinue?';
        
        if (!confirm(confirmMsg)) return;
        
        // Restore saved assignments
        for (var key in snapshot.savedAssignments) {
            assignments[key] = snapshot.savedAssignments[key];
            logBidAction('UNDO-ROLLBACK', key, snapshot.savedAssignments[key], null);
        }
        
        // Restore saved confirmations if any
        if (snapshot.savedConfirmations) {
            for (var key in snapshot.savedConfirmations) {
                confirmations[key] = snapshot.savedConfirmations[key];
            }
        }
        
        // If this was a restore, we need to put history back
        if (snapshot.savedHistory) {
            for (var key in snapshot.savedHistory) {
                bidHistory[key] = snapshot.savedHistory[key];
            }
        } else {
            // If this was a rollback, remove from history what we added
            for (var key in snapshot.savedAssignments) {
                if (bidHistory[key] && bidHistory[key].length > 0) {
                    // Remove the entry this rollback added (same line, same time)
                    var top = bidHistory[key][0];
                    if (top && top.line === snapshot.savedAssignments[key] && top.timestamp === snapshot.timestamp) {
                        bidHistory[key].shift();
                    }
                }
            }
        }
        
        // Did this undo (or a newer one it takes with it) start the newest rebid?
        var latestR = rbLatest();
        var startedRebid = latestR && rollbackStack.slice(0, stackIndex + 1).some(function (s) { return s.rebidMode === 'new' && s.rebidN === latestR.n; });
        // Remove this and all newer rollbacks from stack
        rollbackStack = rollbackStack.slice(stackIndex + 1);
        if (startedRebid && confirm('This rollback started Rebid ' + latestR.n + '.\n\nAlso remove Rebid ' + latestR.n + ' from the rebid history?\n(OK = remove it, Cancel = keep it)')) rbRemoveLatest(false);
        
        closeUndoRollbackDropdown(null);
        saveLocal();
        saveToCloud();
        renderAll();
        updateUndoRollbackDropdown();
    }

    function assignLine(key, value) {
        if (!isAdmin) return;
        var inputValue = value.trim();

        // Get person name for logging
        var parts = key.split('-');
        var prefix = parts[0];
        var nbr = parseInt(parts[1]);
        var group = prefix === 'g1' ? GROUP1 : GROUP2;
        var person = group.find(function(p) { return p.nbr === nbr; });
        var personName = person ? person.name : key;
        var previousLine = assignments[key];

        if (inputValue === '') {
            if (previousLine) {
                logBidAction('REMOVE', personName, previousLine, previousLine);
            }
            delete assignments[key];
            delete confirmations[key];
        } else {
            // Resolve input to composite key based on bidder's group
            // User enters "5", we resolve to "5-SSOM" or "5-SOM" based on bidder
            var lineNbr = resolveLineKey(inputValue, key);

            if (!lineNbr) {
                alert('Invalid line number: ' + inputValue);
                document.getElementById('input-' + key).value = getDisplayNumber(assignments[key]) || '';
                return;
            }

            var line = ANNUAL_BID.find(function(l) { return l.lineNbr === lineNbr; });
            if (!line) {
                // Get expected line type for better error message
                var expectedType = prefix === 'g1' ? 'SSOM' : 'SOM';
                alert(expectedType + ' Line ' + inputValue + ' not found!');
                document.getElementById('input-' + key).value = getDisplayNumber(assignments[key]) || '';
                return;
            }

            var existingKey = null;
            for (var k in assignments) {
                if (assignments[k] === lineNbr && k !== key) {
                    existingKey = k;
                    break;
                }
            }
            if (existingKey) {
                var eParts = existingKey.split('-');
                var ePrefix = eParts[0];
                var eNbr = parseInt(eParts[1]);
                var eGroup = ePrefix === 'g1' ? GROUP1 : GROUP2;
                var ePerson = eGroup.find(function(p) { return p.nbr === eNbr; });
                var displayNum = getDisplayNumber(lineNbr);
                alert('Line ' + displayNum + ' is already assigned to ' + ePerson.name);
                document.getElementById('input-' + key).value = getDisplayNumber(assignments[key]) || '';
                return;
            }

            assignments[key] = lineNbr;
            logBidAction('ASSIGN', personName, lineNbr, previousLine);
        }

        saveLocal();
        saveToCloud();
        renderAll();
    }

    function updateStats() {
        let takenSSOM = 0;
        let takenSOM = 0;
        Object.keys(assignments).forEach(key => {
            if (key.startsWith('g1-')) takenSSOM++;
            else if (key.startsWith('g2-')) takenSOM++;
        });
        document.getElementById('statTakenSSOM').textContent = takenSSOM;
        document.getElementById('statAvailSSOM').textContent = GROUP1.length - takenSSOM;
        document.getElementById('statTakenSOM').textContent = takenSOM;
        document.getElementById('statAvailSOM').textContent = GROUP2.length - takenSOM;
    }

    // Line Summary Functions
    let lineSummaryExpanded = false;

    function toggleLineSummary() {
        lineSummaryExpanded = !lineSummaryExpanded;
        const content = document.getElementById('lineSummaryContent');
        const toggle = document.getElementById('lineSummaryToggle');

        if (lineSummaryExpanded) {
            content.style.display = 'block';
            toggle.textContent = '▼';
            populateLineSummary();
        } else {
            content.style.display = 'none';
            toggle.textContent = '▶';
        }
    }

    function populateLineSummary() {
        if (!ANNUAL_BID || ANNUAL_BID.length === 0) return;

        // Count SSOM vs SOM
        const ssomLines = ANNUAL_BID.filter(l => l.lineDesc === 'SSOM' || (l.lineNbr && String(l.lineNbr).includes('SSOM')));
        const somLines = ANNUAL_BID.filter(l => l.lineDesc === 'SOM' || (l.lineNbr && String(l.lineNbr).includes('SOM') && !String(l.lineNbr).includes('SSOM')));

        // Count relief lines by type
        let xxxLines = 0;      // Full relief - all work days XXX
        let xxLines = 0;       // Full relief - all work days XX
        let partialRelief = 0; // Mixed - some relief + some regular shifts

        ANNUAL_BID.forEach(line => {
            // Get all work shifts (exclude off days)
            const workShifts = line.days.filter(shift => shift && shift !== '--' && shift !== '-');
            if (workShifts.length === 0) return;

            // Check if line has any relief shifts
            const hasXXX = workShifts.some(shift => shift === 'XXX');
            const hasXX = workShifts.some(shift => shift === 'XX');

            if (!hasXXX && !hasXX) return; // No relief at all

            // Check if ALL work shifts are relief
            const allXXX = workShifts.every(shift => shift === 'XXX');
            const allXX = workShifts.every(shift => shift === 'XX');

            if (allXXX) {
                xxxLines++;
            } else if (allXX) {
                xxLines++;
            } else {
                // Has some relief but mixed with regular shifts
                partialRelief++;
            }
        });

        // Count by start time (extract from shift codes)
        const startTimeCounts = {};
        let multipleStartTimeLines = 0;

        ANNUAL_BID.forEach(line => {
            const startTimes = new Set();

            line.days.forEach(shift => {
                if (shift && shift !== '--' && shift !== '-') {
                    // Extract start time code (e.g., E05 from E05A, P12 from P12B)
                    const match = shift.match(/^([EAMP]\d{2})/);
                    if (match) {
                        startTimes.add(match[1]);
                    }
                }
            });

            // Count each unique start time for this line
            startTimes.forEach(st => {
                startTimeCounts[st] = (startTimeCounts[st] || 0) + 1;
            });

            // Check if line has multiple different start times
            if (startTimes.size > 1) {
                multipleStartTimeLines++;
            }
        });

        // Sort start times by time of day
        const sortedStartTimes = Object.entries(startTimeCounts).sort((a, b) => {
            const hourA = parseInt(a[0].substring(1));
            const hourB = parseInt(b[0].substring(1));
            return hourA - hourB;
        });

        // Build HTML
        let html = `
            <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(250px, 1fr)); gap:15px;">
                <!-- Line Type Summary -->
                <div style="background:#0f3460; padding:12px; border-radius:8px; border:1px solid #4ecca3;">
                    <h4 style="color:#e94560; margin:0 0 10px 0; font-size:12px;">📋 Line Types</h4>
                    <div style="display:flex; gap:20px; font-size:13px;">
                        <div><span style="color:#4ecca3; font-weight:bold;">SSOM:</span> <span style="color:#fff;">${ssomLines.length}</span></div>
                        <div><span style="color:#4ecca3; font-weight:bold;">SOM:</span> <span style="color:#fff;">${somLines.length}</span></div>
                        <div><span style="color:#888;">Total:</span> <span style="color:#fff;">${ANNUAL_BID.length}</span></div>
                    </div>
                    <div style="display:flex; gap:15px; font-size:12px; margin-top:8px; padding-top:8px; border-top:1px solid #333; flex-wrap:wrap;">
                        <div><span style="color:#f39c12; font-weight:bold;">XXX Lines:</span> <span style="color:#fff;">${xxxLines}</span></div>
                        <div><span style="color:#f39c12; font-weight:bold;">XX Lines:</span> <span style="color:#fff;">${xxLines}</span></div>
                        <div><span style="color:#9b59b6; font-weight:bold;">Mids/Partial Relief:</span> <span style="color:#fff;">${partialRelief}</span></div>
                    </div>
                </div>

                <!-- Multiple Start Times -->
                <div style="background:#0f3460; padding:12px; border-radius:8px; border:1px solid #9b59b6;">
                    <h4 style="color:#9b59b6; margin:0 0 10px 0; font-size:12px;">🔀 Multiple Start Times</h4>
                    <div style="font-size:13px;">
                        <span style="color:#fff; font-weight:bold; font-size:18px;">${multipleStartTimeLines}</span>
                        <span style="color:#888;"> lines have different start times on different days</span>
                    </div>
                </div>

                <!-- Start Time Breakdown -->
                <div style="background:#0f3460; padding:12px; border-radius:8px; border:1px solid #f39c12; grid-column: span 2;">
                    <h4 style="color:#f39c12; margin:0 0 10px 0; font-size:12px;">⏰ Lines by Start Time</h4>
                    <div style="display:flex; flex-wrap:wrap; gap:8px;">
        `;

        sortedStartTimes.forEach(([startTime, count]) => {
            // Color code by time of day
            let bgColor = '#2d3748';
            const hour = parseInt(startTime.substring(1));
            if (hour >= 5 && hour < 10) bgColor = '#2d4a2d'; // Early morning - green
            else if (hour >= 10 && hour < 14) bgColor = '#4a4a2d'; // Mid-day - yellow
            else if (hour >= 14 && hour < 18) bgColor = '#4a3a2d'; // Afternoon - orange
            else bgColor = '#4a2d4a'; // Evening/night - purple

            html += `
                <div style="background:${bgColor}; padding:6px 12px; border-radius:4px; font-size:11px; min-width:70px; text-align:center;">
                    <div style="color:#fff; font-weight:bold;">${startTime}</div>
                    <div style="color:#888;">${count} line${count !== 1 ? 's' : ''}</div>
                </div>
            `;
        });

        html += `
                    </div>
                </div>
            </div>
        `;

        document.getElementById('lineSummaryContent').innerHTML = html;
    }

    // Header Dropdown Functions
    function toggleHeaderDropdown(dropdownId) {
        const dropdown = document.getElementById(dropdownId);
        const allDropdowns = document.querySelectorAll('.header-dropdown-menu');

        // Close all other dropdowns
        allDropdowns.forEach(d => {
            if (d.id !== dropdownId) {
                d.style.display = 'none';
            }
        });

        // Toggle this dropdown
        dropdown.style.display = dropdown.style.display === 'none' ? 'block' : 'none';
    }

    function closeHeaderDropdowns() {
        const allDropdowns = document.querySelectorAll('.header-dropdown-menu');
        allDropdowns.forEach(d => d.style.display = 'none');
    }

    // Close dropdowns when clicking outside
    document.addEventListener('click', function(e) {
        if (!e.target.closest('.header-dropdown')) {
            closeHeaderDropdowns();
        }
    });

    function showLegend() {
        document.getElementById('legendModal').classList.add('show');
    }

    function hideLegend() {
        document.getElementById('legendModal').classList.remove('show');
    }

    // Open Year Timeline with current bid year parameter
    function openYearTimeline() {
        const bidYear = BID_CONFIG.getBidYear();
        const defaultYear = BID_CONFIG.DEFAULT_BID_YEAR;
        let url = 'year_timeline.html';

        // Pass bidYear parameter if not using default year
        if (bidYear !== defaultYear) {
            url += `?bidYear=${bidYear}`;
        }

        window.location.href = url;
    }

    // Holiday Summary Functions
    // HOLIDAY_PATTERN_MAP - Dynamically generated based on bid year
    // Get current HOLIDAY_PATTERN_MAP from window (set by bid_app_init.js)
    // This function ensures we always get the current year's data
    function getHolidayPatternMap() {
        if (typeof window.HOLIDAY_PATTERN_MAP !== 'undefined' && Object.keys(window.HOLIDAY_PATTERN_MAP).length > 0) {
            return window.HOLIDAY_PATTERN_MAP;
        }
        // Fallback if bid_app_init.js hasn't run yet (shouldn't happen in normal flow)
        console.warn('[BidApp] Using fallback HOLIDAY_PATTERN_MAP - bid_app_init.js may not have run');
        return {
            'SUPER': { day: 1, date: '2027-2-14', name: 'Super Bowl', fullDate: 'Feb 14, 2027' },
            'EAST2': { day: 2, date: '2027-3-28', name: 'Easter Sunday', fullDate: 'Mar 28, 2027' },
            'STPAT': { day: 3, date: '2027-3-17', name: "St. Patrick's Day", fullDate: 'Mar 17, 2027' },
            'LABOR': { day: 4, date: '2026-9-7', name: 'Labor Day', fullDate: 'Sep 7, 2026' },
            'MOM': { day: 4, date: '2026-5-10', name: "Mother's Day", fullDate: 'May 10, 2026' },
            'XMAS': { day: 5, date: '2026-12-25', name: 'Christmas', fullDate: 'Dec 25, 2026' },
            'EAST1': { day: 5, date: '2026-4-5', name: 'Easter Sunday', fullDate: 'Apr 5, 2026' },
            'MEMOR': { day: 7, date: '2026-5-25', name: 'Memorial Day', fullDate: 'May 25, 2026' },
            'DAD': { day: 10, date: '2026-6-21', name: "Father's Day", fullDate: 'Jun 21, 2026' },
            '4TH': { day: 11, date: '2026-7-4', name: 'July 4th', fullDate: 'Jul 4, 2026' },
            'NYD': { day: 12, date: '2027-1-1', name: "New Year's Day", fullDate: 'Jan 1, 2027' },
            'THX': { day: 12, date: '2026-11-26', name: 'Thanksgiving', fullDate: 'Nov 26, 2026' }
        };
    }

    function generateHolidaySummary() {
        const HOLIDAY_PATTERN_MAP = getHolidayPatternMap();
        // Create sorted holiday list for legend with emojis
        const holidayEmojis = {
            'EAST1': '🐰',
            'EAST2': '🐰',
            'MOM': '💐',
            'MEMOR': '🎖️',
            'DAD': '👔',
            '4TH': '🎆',
            'LABOR': '⚒️',
            'THX': '🦃',
            'XMAS': '🎄',
            'NYD': '🎉',
            'SUPER': '🏈',
            'STPAT': '☘️'
        };

        const sortedHolidays = Object.entries(HOLIDAY_PATTERN_MAP).sort((a, b) => {
            const dateA = new Date(a[1].date.replace(/-/g, '/'));
            const dateB = new Date(b[1].date.replace(/-/g, '/'));
            return dateA - dateB;
        });

        // Use dynamic year title from BID_CONFIG
        const yearDisplay = (typeof BID_CONFIG !== 'undefined') ? BID_CONFIG.getDisplayTitle() : '2026-2027';
        let html = `
            <div style="background:#0f3460; border-radius:8px; padding:15px; margin-bottom:20px;">
                <h4 style="color:#e94560; margin-bottom:8px; font-size:13px;">🎊 Holiday Abbreviations (${yearDisplay})</h4>
                <p style="color:#888; font-size:10px; margin:0 0 10px 0;">💡 Click holidays to filter - shows only lines with those holidays OFF</p>
                <div id="holidayFilterStatus" style="display:none; background:#1a1a2e; padding:6px 10px; border-radius:4px; margin-bottom:10px; font-size:11px;"></div>
                <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:8px;">
        `;

        sortedHolidays.forEach(([abbrev, info]) => {
            const emoji = holidayEmojis[abbrev] || '🎉';
            html += `
                <div class="holiday-filter-item" data-holiday="${abbrev}" onclick="toggleHolidayFilter('${abbrev}')" style="display:flex; gap:8px; padding:5px 8px; font-size:11px; border-bottom:1px solid rgba(233,69,96,0.2); cursor:pointer; border-radius:4px; transition:all 0.2s;">
                    <span style="font-size:16px;">${emoji}</span>
                    <span style="color:#4ecca3; font-weight:bold; min-width:55px;">${abbrev}</span>
                    <span style="color:#eee; flex:1;">${info.name}</span>
                    <span style="color:#888; font-size:10px;">${info.fullDate}</span>
                </div>
            `;
        });

        html += `
                </div>
            </div>

            <div style="margin-top:10px;">
                <h4 style="color:#4ecca3; margin-bottom:15px; font-size:14px;">📋 Quick Reference by Line</h4>
                <div style="max-height:400px; overflow-y:auto;">
                    <table style="width:100%; border-collapse:collapse; font-size:11px;">
                        <thead>
                            <tr style="background:#0f3460; position:sticky; top:0;">
                                <th style="padding:8px 6px; text-align:left; color:#e94560;">Line</th>
                                <th style="padding:8px 6px; text-align:left; color:#e94560;">Description</th>
                                <th style="padding:8px 6px; text-align:left; color:#e94560;">Holidays Off</th>
                                <th style="padding:8px 6px; text-align:center; color:#e94560;">#</th>
                            </tr>
                        </thead>
                        <tbody>
        `;

        ANNUAL_BID.forEach(line => {
            const holidaysOff = [];
            Object.entries(HOLIDAY_PATTERN_MAP).forEach(([abbrev, info]) => {
                const patternDayIndex = info.day - 1;
                const dayValue = line.days[patternDayIndex];
                if (dayValue === '--' || dayValue === '-') {
                    holidaysOff.push(abbrev);
                }
            });

            // Sort holidays chronologically
            holidaysOff.sort((a, b) => {
                const dateA = new Date(HOLIDAY_PATTERN_MAP[a].date.replace(/-/g, '/'));
                const dateB = new Date(HOLIDAY_PATTERN_MAP[b].date.replace(/-/g, '/'));
                return dateA - dateB;
            });

            const bgColor = holidaysOff.length >= 6 ? 'rgba(78,204,163,0.15)' :
                           holidaysOff.length >= 4 ? 'rgba(240,165,0,0.15)' :
                           'transparent';

            html += `
                <tr style="border-bottom:1px solid #0f3460; background:${bgColor};">
                    <td style="padding:6px; color:#4ecca3; font-weight:bold;">${line.lineNbr}</td>
                    <td style="padding:6px; color:#888;">${line.lineDesc}</td>
                    <td style="padding:6px; color:#eee;">${holidaysOff.join(', ') || '<span style="color:#555;">None</span>'}</td>
                    <td style="padding:6px; text-align:center; color:${holidaysOff.length >= 6 ? '#4ecca3' : holidaysOff.length >= 4 ? '#f0a500' : '#888'}; font-weight:bold;">${holidaysOff.length}</td>
                </tr>
            `;
        });

        html += `
                        </tbody>
                    </table>
                </div>
                <div style="margin-top:10px; font-size:10px; color:#888;">
                    <span style="display:inline-block; width:12px; height:12px; background:rgba(78,204,163,0.15); border-radius:2px; margin-right:4px; vertical-align:middle;"></span> 6+ holidays off
                    <span style="display:inline-block; width:12px; height:12px; background:rgba(240,165,0,0.15); border-radius:2px; margin-left:15px; margin-right:4px; vertical-align:middle;"></span> 4-5 holidays off
                </div>
            </div>
        `;

        return html;
    }

    function showHolidaySummary() {
        document.getElementById('holidaySummaryContent').innerHTML = generateHolidaySummary();
        document.getElementById('holidaySummaryModal').classList.add('show');
    }

    function hideHolidaySummary() {
        document.getElementById('holidaySummaryModal').classList.remove('show');
        // Clear holiday filters when closing modal
        selectedHolidayFilters = [];
        applyHolidayFilter();
    }

    // Holiday Filter Functions
    let selectedHolidayFilters = [];

    function toggleHolidayFilter(abbrev) {
        const idx = selectedHolidayFilters.indexOf(abbrev);
        if (idx === -1) {
            selectedHolidayFilters.push(abbrev);
        } else {
            selectedHolidayFilters.splice(idx, 1);
        }
        updateHolidayFilterUI();
        applyHolidayFilter();
    }

    function updateHolidayFilterUI() {
        const items = document.querySelectorAll('.holiday-filter-item');
        items.forEach(item => {
            const abbrev = item.dataset.holiday;
            if (selectedHolidayFilters.includes(abbrev)) {
                item.style.background = '#2d5a4a';
                item.style.border = '2px solid #4ecca3';
            } else {
                item.style.background = 'transparent';
                item.style.border = '2px solid transparent';
            }
        });

        // Update filter status display
        const statusEl = document.getElementById('holidayFilterStatus');
        if (statusEl) {
            if (selectedHolidayFilters.length > 0) {
                statusEl.innerHTML = '<span style="color:#4ecca3;">🔍 Filtering: </span><span style="color:#e94560;">' + selectedHolidayFilters.join(', ') + '</span> <button onclick="clearHolidayFilters()" style="margin-left:10px; padding:2px 8px; font-size:10px; background:#e94560; color:white; border:none; border-radius:3px; cursor:pointer;">Clear All</button>';
                statusEl.style.display = 'block';
            } else {
                statusEl.style.display = 'none';
            }
        }
    }

    function clearHolidayFilters() {
        selectedHolidayFilters = [];
        updateHolidayFilterUI();
        applyHolidayFilter();
    }

    function applyHolidayFilter() {
        const HOLIDAY_PATTERN_MAP = getHolidayPatternMap();

        // Filter the Quick Reference table in the modal
        const tableRows = document.querySelectorAll('#holidaySummaryContent tbody tr');
        tableRows.forEach(row => {
            if (selectedHolidayFilters.length === 0) {
                row.style.display = '';
                return;
            }

            // Check if this line has ALL selected holidays off
            const holidaysCell = row.querySelector('td:nth-child(3)');
            if (!holidaysCell) return;

            const lineHolidays = holidaysCell.textContent.split(',').map(h => h.trim());
            const hasAllSelected = selectedHolidayFilters.every(h => lineHolidays.includes(h));
            row.style.display = hasAllSelected ? '' : 'none';
        });

        // Also filter main page line rows
        const lineRows = document.querySelectorAll('.line-row');
        lineRows.forEach(row => {
            if (selectedHolidayFilters.length === 0) {
                row.classList.remove('holiday-filtered');
                return;
            }

            // Get line number from this row
            const lineNbrEl = row.querySelector('.line-nbr');
            if (!lineNbrEl) return;
            const lineNbr = lineNbrEl.textContent.trim();

            // Find this line in ANNUAL_BID
            const line = ANNUAL_BID.find(l => String(l.lineNbr) === lineNbr || String(l.lineNbr).padStart(3, '0') === lineNbr.padStart(3, '0'));
            if (!line) return;

            // Check if line has all selected holidays off
            let hasAllSelected = true;
            for (const abbrev of selectedHolidayFilters) {
                const holidayInfo = HOLIDAY_PATTERN_MAP[abbrev];
                if (holidayInfo) {
                    const patternDayIndex = holidayInfo.day - 1;
                    const dayValue = line.days[patternDayIndex];
                    if (dayValue !== '--' && dayValue !== '-') {
                        hasAllSelected = false;
                        break;
                    }
                }
            }

            if (hasAllSelected) {
                row.classList.remove('holiday-filtered');
            } else {
                row.classList.add('holiday-filtered');
            }
        });
    }

    // Swap Compare Functions
    let currentSwapCategory = 'fiveSevenOff';
    let swapAnalysisCache = null;

    // Relief days (XX / XXX) have no set hours until they're bid out about a month ahead.
    // Default relief shift: 09:00-21:00 (used by the rest rule here and by the ASCENT export).
    var RELIEF_START_HOUR = 9;

    function isReliefShift(code) {
        return typeof code === 'string' && code.startsWith('XX');
    }

    function getShiftStartHour(shiftCode) {
        if (!shiftCode || shiftCode === '--' || shiftCode === '-') return null;
        if (isReliefShift(shiftCode)) return RELIEF_START_HOUR;
        const match = shiftCode.match(/[EAMP](\d{2})/);
        if (match) return parseInt(match[1]);
        return null;
    }

    function getShiftEndHour(startHour) {
        if (startHour === null) return null;
        return (startHour + 12) % 24;
    }

    function has8HourRest(shiftCodeA, shiftCodeB) {
        // X for X is a straight swap: both are relief until they're bid out, so no rest conflict
        if (isReliefShift(shiftCodeA) && isReliefShift(shiftCodeB)) return true;
        const startA = getShiftStartHour(shiftCodeA);
        const startB = getShiftStartHour(shiftCodeB);
        if (startA === null || startB === null) return true;

        const endA = getShiftEndHour(startA);

        // Check if shiftA is overnight (starts at noon or later = ends next morning)
        // Overnight shifts end in the early AM hours of the NEXT calendar day
        const isOvernightA = startA >= 12;

        let restHours;
        if (isOvernightA) {
            // ShiftA ends on day N+1 at hour endA (early morning)
            // ShiftB starts on day N+1 at hour startB
            // Rest = startB - endA (can be negative if overlap)
            restHours = startB - endA;
        } else {
            // ShiftA ends on day N at hour endA
            // ShiftB starts on day N+1 at hour startB
            // Rest = hours until midnight + hours into next day
            restHours = (24 - endA) + startB;
        }

        return restHours >= 8;
    }

    function getWorkDays(line) {
        return line.days.map((d, i) => (d !== '--' && d !== '-') ? i : -1).filter(i => i !== -1);
    }

    function getOffDays(line) {
        return line.days.map((d, i) => (d === '--' || d === '-') ? i : -1).filter(i => i !== -1);
    }

    function getWorkBlocks(line) {
        const workDays = getWorkDays(line);
        if (workDays.length === 0) return [];
        const blocks = [];
        let start = workDays[0], end = workDays[0];
        for (let i = 1; i < workDays.length; i++) {
            if (workDays[i] === end + 1) { end = workDays[i]; }
            else {
                blocks.push({ start, end, days: [] });
                for (let d = start; d <= end; d++) blocks[blocks.length-1].days.push(d);
                start = workDays[i]; end = workDays[i];
            }
        }
        blocks.push({ start, end, days: [] });
        for (let d = start; d <= end; d++) blocks[blocks.length-1].days.push(d);

        // Check for wraparound: if first block starts at 0 and last block ends at 11, merge them
        if (blocks.length >= 2 && blocks[0].start === 0 && blocks[blocks.length-1].end === 11) {
            const first = blocks[0];
            const last = blocks[blocks.length-1];
            // Merge last into first (wraparound block)
            const mergedDays = [...last.days, ...first.days];
            blocks[0] = { start: last.start, end: first.end, days: mergedDays, wraps: true };
            blocks.pop();
        }

        return blocks;
    }

    function canPickupBlock(lineA, lineB, block) {
        const offA = getOffDays(lineA);
        if (!block.days.every(d => offA.includes(d))) return false;
        const dayBefore = (block.start - 1 + 12) % 12;
        const dayAfter = (block.end + 1) % 12;
        if (!has8HourRest(lineA.days[dayBefore], lineB.days[block.start])) return false;
        if (!has8HourRest(lineB.days[block.end], lineA.days[dayAfter])) return false;
        return true;
    }

    function areConsecutive(days) {
        if (days.length <= 1) return true;
        const sorted = [...days].sort((a,b) => a - b);

        // Check for simple consecutive (no wraparound)
        let simple = true;
        for (let i = 1; i < sorted.length; i++) {
            if (sorted[i] !== sorted[i-1] + 1) { simple = false; break; }
        }
        if (simple) return true;

        // Check for wraparound consecutive (e.g., [0, 1, 10, 11] is 10-11-0-1)
        // This only works if the gap is exactly at the 11-0 boundary
        if (sorted[0] === 0 && sorted[sorted.length - 1] === 11) {
            // Find where the gap is
            let gapIdx = -1;
            for (let i = 1; i < sorted.length; i++) {
                if (sorted[i] !== sorted[i-1] + 1) {
                    if (gapIdx !== -1) return false; // More than one gap
                    gapIdx = i;
                }
            }
            // The gap should split into two consecutive runs that meet at 11-0
            if (gapIdx !== -1) {
                const lowRun = sorted.slice(0, gapIdx);
                const highRun = sorted.slice(gapIdx);
                // lowRun must end at some point, highRun must end at 11, and lowRun must start at 0
                // So combined: highRun (ending at 11) + lowRun (starting at 0) wraps around
                if (highRun[highRun.length - 1] === 11 && lowRun[0] === 0) {
                    return true; // Wraparound consecutive
                }
            }
        }

        return false;
    }

    function getMaxConsecutiveFromSet(offDays) {
        if (offDays.length === 0) return 0;
        const sorted = [...offDays].sort((a,b) => a - b);
        let max = 1, curr = 1;
        for (let i = 1; i < sorted.length; i++) {
            if (sorted[i] === sorted[i-1] + 1) { curr++; max = Math.max(max, curr); }
            else { curr = 1; }
        }
        if (sorted.includes(11) && sorted.includes(0)) {
            let wrap = 0;
            for (let d = 11; d >= 0 && sorted.includes(d); d--) wrap++;
            for (let d = 0; d < 12 && sorted.includes(d); d++) wrap++;
            max = Math.max(max, wrap);
        }
        return max;
    }

    function swapDataReady() {
        return typeof ANNUAL_BID !== 'undefined' && ANNUAL_BID && ANNUAL_BID.length > 0 &&
               typeof ALL_LINES_CALENDAR !== 'undefined' && ALL_LINES_CALENDAR && Object.keys(ALL_LINES_CALENDAR).length > 0;
    }

    function analyzeSwapPairs() {
        if (swapAnalysisCache) return swapAnalysisCache;
        if (!swapDataReady()) return { fiveSevenOff: { ssom: [], som: [] }, twoDayPickup: { ssom: [], som: [] } };   // never cache an empty result
        // Filter by lineDesc, not line number - there are overlapping numbers between SSOM and SOM
        const ssomLines = ANNUAL_BID.filter(l => l.lineDesc === 'SSOM');
        const somLines = ANNUAL_BID.filter(l => l.lineDesc === 'SOM');
        const results = { fiveSevenOff: { ssom: [], som: [] }, twoDayPickup: { ssom: [], som: [] } };
        analyzeGroup(ssomLines, results, 'ssom');
        analyzeGroup(somLines, results, 'som');
        swapAnalysisCache = results;
        return results;
    }

    function analyzeGroup(lines, results, groupKey) {
        for (let i = 0; i < lines.length; i++) {
            for (let j = i + 1; j < lines.length; j++) {
                const lineA = lines[i], lineB = lines[j];
                const blocksA = getWorkBlocks(lineA), blocksB = getWorkBlocks(lineB);
                const twoBlocksA = blocksA.filter(b => b.days.length === 2);
                const twoBlocksB = blocksB.filter(b => b.days.length === 2);
                const threeBlocksA = blocksA.filter(b => b.days.length === 3);
                const threeBlocksB = blocksB.filter(b => b.days.length === 3);

                // 5 ON / 7 OFF - A picks up B's 2-day + A's own 3-day = 5 consecutive
                twoBlocksB.forEach(blockB2 => {
                    threeBlocksA.forEach(blockA3 => {
                        const combinedA = [...blockB2.days, ...blockA3.days].sort((a,b) => a - b);
                        if (combinedA.length === 5 && areConsecutive(combinedA) && canPickupBlock(lineA, lineB, blockB2)) {
                            twoBlocksA.forEach(blockA2 => {
                                threeBlocksB.forEach(blockB3 => {
                                    const combinedB = [...blockA2.days, ...blockB3.days].sort((a,b) => a - b);
                                    if (combinedB.length === 5 && areConsecutive(combinedB) && canPickupBlock(lineB, lineA, blockA2)) {
                                        const offA = getOffDays(lineA), offB = getOffDays(lineB);
                                        const newOffA = offA.filter(d => !blockB2.days.includes(d));
                                        blockA2.days.forEach(d => { if (!newOffA.includes(d)) newOffA.push(d); });
                                        const newOffB = offB.filter(d => !blockA2.days.includes(d));
                                        blockB2.days.forEach(d => { if (!newOffB.includes(d)) newOffB.push(d); });
                                        const consOffA = getMaxConsecutiveFromSet(newOffA);
                                        const consOffB = getMaxConsecutiveFromSet(newOffB);
                                        if (consOffA >= 7 && consOffB >= 7) {
                                            results.fiveSevenOff[groupKey].push({
                                                lineA, lineB, aPicksUp: blockB2, aOwn3Day: blockA3, aResult: combinedA,
                                                bPicksUp: blockA2, bOwn3Day: blockB3, bResult: combinedB, consOffA, consOffB
                                            });
                                        }
                                    }
                                });
                            });
                        }
                    });
                });

                // 2-DAY PICKUP - Find adjacent 2-day blocks between lines
                twoBlocksA.forEach(blockA2 => {
                    twoBlocksB.forEach(blockB2 => {
                        // Check if blocks are adjacent (A then B, or B then A)
                        // Account for 12-day cycle wraparound
                        // Use each block's own first/last day in pattern order. A block that wraps
                        // around the cycle (days 12 and 1) starts at 11 and ends at 0, so min/max
                        // can't be used here (that missed every pair involving a wrap-around block).
                        const aStart = blockA2.days[0], aEnd = blockA2.days[blockA2.days.length - 1];
                        const bStart = blockB2.days[0], bEnd = blockB2.days[blockB2.days.length - 1];

                        let combined = null;
                        let order = null;

                        // A's block then B's block (B starts the day after A ends, cycle-aware)
                        if (bStart === (aEnd + 1) % 12) {
                            combined = [...blockA2.days, ...blockB2.days];
                            order = 'AB';
                        }
                        // B's block then A's block
                        else if (aStart === (bEnd + 1) % 12) {
                            combined = [...blockB2.days, ...blockA2.days];
                            order = 'BA';
                        }

                        if (!combined || combined.length !== 4) return;

                        // Check Line A is off on Block B days and can pick it up
                        const offA = getOffDays(lineA);
                        if (!blockB2.days.every(d => offA.includes(d))) return;
                        if (!canPickupBlock(lineA, lineB, blockB2)) return;

                        // Check Line B is off on Block A days and can pick it up
                        const offB = getOffDays(lineB);
                        if (!blockA2.days.every(d => offB.includes(d))) return;
                        if (!canPickupBlock(lineB, lineA, blockA2)) return;

                        // Valid pair! Both can pick up each other's adjacent block
                        results.twoDayPickup[groupKey].push({
                            lineA, lineB,
                            blockA: blockA2,
                            blockB: blockB2,
                            combined: combined,
                            order: order
                        });
                    });
                });
            }
        }
    }

    function renderPatternVisual(days, highlightDays, highlightColor) {
        highlightDays = highlightDays || [];
        highlightColor = highlightColor || '#e94560';
        return '<div style="display:flex; gap:1px; flex-wrap:wrap;">' + days.map(function(d, i) {
            var isOff = d === '--' || d === '-';
            var isHL = highlightDays.includes(i);
            var bg = isOff ? '#00FF00' : '#FFC000';
            var border = isHL ? '2px solid ' + highlightColor : '1px solid #333';
            var text = isOff ? '--' : d.substring(0, 3);
            return '<div style="width:32px; height:24px; display:flex; flex-direction:column; align-items:center; justify-content:center; font-size:7px; background:' + bg + '; color:#000; border-radius:2px; border:' + border + ';"><span style="font-size:6px; opacity:0.7;">' + (i+1) + '</span><span style="font-weight:bold;">' + text + '</span></div>';
        }).join('') + '</div>';
    }

    function renderFiveSevenPair(pair) {
        var ltb = getLineToBidder();
        var bA = ltb[pair.lineA.lineNbr] || '<span style="color:#4ecca3;">Available</span>';
        var bB = ltb[pair.lineB.lineNbr] || '<span style="color:#4ecca3;">Available</span>';
        return '<div style="background:#0f3460; border-radius:8px; padding:15px; margin-bottom:12px;">' +
            '<div style="display:flex; justify-content:space-between; margin-bottom:12px;"><span style="color:#e94560; font-weight:bold; font-size:14px;">Line ' + pair.lineA.lineNbr + ' (' + pair.lineA.lineDesc + ') ↔ Line ' + pair.lineB.lineNbr + ' (' + pair.lineB.lineDesc + ')</span><span style="color:#4ecca3; font-size:11px;">5 On / 7 Off</span></div>' +
            '<div style="display:grid; grid-template-columns:1fr 1fr; gap:15px; margin-bottom:15px;">' +
                '<div style="background:#1a1a2e; padding:10px; border-radius:6px;"><div style="font-size:11px; color:#888; margin-bottom:6px;"><strong style="color:#eee;">Line ' + pair.lineA.lineNbr + ' (' + pair.lineA.lineDesc + ')</strong> <span style="color:#f0a500;">' + bA + '</span></div>' + renderPatternVisual(pair.lineA.days, pair.aPicksUp.days, '#e94560') + '<div style="font-size:10px; color:#888; margin-top:6px;">Picks up days ' + pair.aPicksUp.days.map(function(d){return d+1;}).join(',') + ' <span style="color:#e94560;">(red)</span></div></div>' +
                '<div style="background:#1a1a2e; padding:10px; border-radius:6px;"><div style="font-size:11px; color:#888; margin-bottom:6px;"><strong style="color:#eee;">Line ' + pair.lineB.lineNbr + ' (' + pair.lineB.lineDesc + ')</strong> <span style="color:#f0a500;">' + bB + '</span></div>' + renderPatternVisual(pair.lineB.days, pair.bPicksUp.days, '#9b59b6') + '<div style="font-size:10px; color:#888; margin-top:6px;">Picks up days ' + pair.bPicksUp.days.map(function(d){return d+1;}).join(',') + ' <span style="color:#9b59b6;">(purple)</span></div></div>' +
            '</div>' +
            '<div style="background:#1a1a2e; padding:12px; border-radius:6px;"><div style="font-size:12px; color:#4ecca3; font-weight:bold; margin-bottom:8px;">After Swap:</div>' +
                '<div style="display:grid; grid-template-columns:1fr 1fr; gap:15px; font-size:11px;">' +
                    '<div><div style="color:#e94560; font-weight:bold;">Line ' + pair.lineA.lineNbr + ' (' + pair.lineA.lineDesc + '):</div><div style="color:#eee;">Works days ' + pair.aResult.map(function(d){return d+1;}).join(',') + ' <span style="color:#4ecca3;">(5 consecutive)</span></div><div style="color:#888;">' + pair.consOffA + ' consecutive days off</div></div>' +
                    '<div><div style="color:#9b59b6; font-weight:bold;">Line ' + pair.lineB.lineNbr + ' (' + pair.lineB.lineDesc + '):</div><div style="color:#eee;">Works days ' + pair.bResult.map(function(d){return d+1;}).join(',') + ' <span style="color:#4ecca3;">(5 consecutive)</span></div><div style="color:#888;">' + pair.consOffB + ' consecutive days off</div></div>' +
                '</div></div></div>';
    }

    function renderTwoDayPickupPair(pair) {
        var ltb = getLineToBidder();
        var bA = ltb[pair.lineA.lineNbr] || '<span style="color:#4ecca3;">Available</span>';
        var bB = ltb[pair.lineB.lineNbr] || '<span style="color:#4ecca3;">Available</span>';
        var daysStr = pair.combined.map(function(d){return d+1;}).join(',');
        return '<div style="background:#0f3460; border-radius:8px; padding:15px; margin-bottom:12px;">' +
            '<div style="display:flex; justify-content:space-between; margin-bottom:12px;"><span style="color:#e94560; font-weight:bold; font-size:14px;">Line ' + pair.lineA.lineNbr + ' (' + pair.lineA.lineDesc + ') ↔ Line ' + pair.lineB.lineNbr + ' (' + pair.lineB.lineDesc + ')</span><span style="color:#9b59b6; font-size:11px;">2-Day Pickup (4 On)</span></div>' +
            '<div style="display:grid; grid-template-columns:1fr 1fr; gap:15px; margin-bottom:15px;">' +
                '<div style="background:#1a1a2e; padding:10px; border-radius:6px;"><div style="font-size:11px; color:#888; margin-bottom:6px;"><strong style="color:#eee;">Line ' + pair.lineA.lineNbr + ' (' + pair.lineA.lineDesc + ')</strong> <span style="color:#f0a500;">' + bA + '</span></div>' + renderPatternVisual(pair.lineA.days, pair.blockA.days, '#e94560') + '<div style="font-size:10px; color:#888; margin-top:6px;">Has days ' + pair.blockA.days.map(function(d){return d+1;}).join(',') + ' <span style="color:#e94560;">(red)</span></div></div>' +
                '<div style="background:#1a1a2e; padding:10px; border-radius:6px;"><div style="font-size:11px; color:#888; margin-bottom:6px;"><strong style="color:#eee;">Line ' + pair.lineB.lineNbr + ' (' + pair.lineB.lineDesc + ')</strong> <span style="color:#f0a500;">' + bB + '</span></div>' + renderPatternVisual(pair.lineB.days, pair.blockB.days, '#9b59b6') + '<div style="font-size:10px; color:#888; margin-top:6px;">Has days ' + pair.blockB.days.map(function(d){return d+1;}).join(',') + ' <span style="color:#9b59b6;">(purple)</span></div></div>' +
            '</div>' +
            '<div style="background:#1a1a2e; padding:12px; border-radius:6px;"><div style="font-size:12px; color:#4ecca3; font-weight:bold; margin-bottom:8px;">Alternating Cycles - Both work days ' + daysStr + ' (4 consecutive):</div>' +
                '<div style="display:grid; grid-template-columns:1fr 1fr; gap:15px; font-size:11px;">' +
                    '<div><div style="color:#e94560; font-weight:bold;">Cycle 1 - Line ' + pair.lineA.lineNbr + ' (' + pair.lineA.lineDesc + ') picks up:</div><div style="color:#eee;">Picks up days ' + pair.blockB.days.map(function(d){return d+1;}).join(',') + ' + own days ' + pair.blockA.days.map(function(d){return d+1;}).join(',') + '</div><div style="color:#888;">Line ' + pair.lineB.lineNbr + ' (' + pair.lineB.lineDesc + ') gets extended off</div></div>' +
                    '<div><div style="color:#9b59b6; font-weight:bold;">Cycle 2 - Line ' + pair.lineB.lineNbr + ' (' + pair.lineB.lineDesc + ') picks up:</div><div style="color:#eee;">Picks up days ' + pair.blockA.days.map(function(d){return d+1;}).join(',') + ' + own days ' + pair.blockB.days.map(function(d){return d+1;}).join(',') + '</div><div style="color:#888;">Line ' + pair.lineA.lineNbr + ' (' + pair.lineA.lineDesc + ') gets extended off</div></div>' +
                '</div></div></div>';
    }

    function renderExampleDiagram(category) {
        var html = '<div style="background:#1a1a2e; padding:15px; border-radius:8px; margin-bottom:20px;"><h4 style="color:#4ecca3; margin-bottom:10px; font-size:13px;">📖 How This Works</h4>';
        if (category === 'fiveSevenOff') {
            html += '<div style="color:#eee; font-size:12px; line-height:1.6;"><p style="margin-bottom:10px;">Each person picks up the other\'s 2-day block to combine with their own 3-day block = 5 consecutive work days and 7 consecutive off. <b style="color:#4ecca3;">Every ✓ pair can also do it the other way:</b> trade 3-day blocks instead (each picks up the other\'s 3 days next to their own 2), so each person works the other set of days. Auto-Swap in Your Edit offers both.</p>' +
                '<div style="background:#0f3460; padding:12px; border-radius:6px; font-size:11px;"><div style="color:#e94560; font-weight:bold; margin-bottom:4px;">Example with Lines 1 & 2:</div>' +
                '<div style="color:#888; margin-bottom:8px;">Line 1 original: Works 3,4,5 (3-day) and 9,10 (2-day) | Off 1,2,6,7,8,11,12<br>Line 2 original: Works 1,2 (2-day) and 6,7,8 (3-day) | Off 3,4,5,9,10,11,12</div>' +
                '<div style="color:#4ecca3; font-weight:bold; margin-bottom:4px;">After Swap:</div>' +
                '<div style="color:#eee;">Line 1 picks up days 1,2 → Works 1,2,3,4,5 (5 on) | Off 6-12 (7 off)<br>Line 2 picks up days 9,10 → Works 6,7,8,9,10 (5 on) | Off 1-5,11,12 (7 off)</div></div></div>';
        } else {
            html += '<div style="color:#eee; font-size:12px; line-height:1.6;"><p style="margin-bottom:10px;">Each person picks up the other\'s 2-day block on alternating cycles to work 4 consecutive days.</p>' +
                '<div style="background:#0f3460; padding:12px; border-radius:6px; font-size:11px;"><div style="color:#e94560; font-weight:bold; margin-bottom:4px;">Cycle 1:</div>' +
                '<div style="color:#888; margin-bottom:8px;">Line A picks up Line B\'s 2-day → A works 4 consecutive (own 2 + pickup 2)<br>Line B gives up 2 days → B gets extended off</div>' +
                '<div style="color:#9b59b6; font-weight:bold; margin-bottom:4px;">Cycle 2:</div>' +
                '<div style="color:#888;">Line B picks up Line A\'s 2-day → B works 4 consecutive<br>Line A gives up 2 days → A gets extended off</div></div></div>';
        }
        return html + '</div>';
    }

    // Custom Dropdown Functions

    function toggleDropdown(id) {
        var options = document.getElementById('options' + id);
        var allOptions = document.querySelectorAll('.dropdown-options');
        
        // Close all other dropdowns
        for (var i = 0; i < allOptions.length; i++) {
            if (allOptions[i].id !== 'options' + id) {
                allOptions[i].classList.remove('show');
            }
        }
        
        // Toggle this dropdown
        options.classList.toggle('show');
    }
    
    function selectDropdownOption(id, lineNbr, lineDesc) {
        var selected = document.querySelector('#dropdown' + id + ' .dropdown-selected');
        var hidden = document.getElementById('manualCompareLine' + id);
        var options = document.getElementById('options' + id);
        var input = document.getElementById('lineInput' + id);

        var displayNum = getDisplayNumber(lineNbr);
        var displayHtml = '<span style="color:#4ecca3; font-weight:bold;">Line ' + displayNum + '</span> <span style="color:#888;">(' + lineDesc + ')</span>';
        selected.innerHTML = displayHtml + '<span style="margin-left:auto;color:#4ecca3;">▼</span>';
        hidden.value = lineNbr;  // Store composite key for lookups
        if (input) {
            input.value = displayNum;  // Display number only
            input.style.borderColor = '#4ecca3';
        }
        options.classList.remove('show');
    }
    
    function clearDropdownSelection(id, placeholder) {
        var selected = document.querySelector('#dropdown' + id + ' .dropdown-selected');
        var hidden = document.getElementById('manualCompareLine' + id);
        var options = document.getElementById('options' + id);
        var input = document.getElementById('lineInput' + id);
        
        selected.innerHTML = '<span>' + placeholder + '</span><span style="margin-left:auto;color:#4ecca3;">▼</span>';
        hidden.value = '';
        if (input) {
            input.value = '';
            input.style.borderColor = '#4ecca3';
        }
        options.classList.remove('show');
    }
    
    function generatePatternPreview(lineData) {
        var html = '<div class="pattern-preview">';
        lineData.days.forEach(function(day, idx) {
            var colorCode = lineData.dayCodes[idx];
            var bgColor = getColorForCode(colorCode);
            var textColor = needsLightText(colorCode) ? '#fff' : '#000';
            var displayText = day === '--' ? 'OFF' : day;
            html += '<div class="pattern-day" style="background:' + bgColor + '; color:' + textColor + ';">' + displayText + '</div>';
        });
        html += '</div>';
        return html;
    }
    
    function populateManualCompareDropdowns() {
        var dropdownIds = ['A', 'B', 'C', 'D', 'E'];
        var placeholders = ['Select Line', 'Select Line', '(optional)', '(optional)', '(optional)'];
        
        dropdownIds.forEach(function(id, idx) {
            var optionsContainer = document.getElementById('options' + id);
            if (!optionsContainer) return;
            
            var html = '<div class="dropdown-clear" onclick="clearDropdownSelection(\'' + id + '\', \'' + placeholders[idx] + '\')">' + (placeholders[idx] === 'Select Line' ? 'Clear' : placeholders[idx]) + '</div>';
            
            // Add all lines with pattern preview
            ANNUAL_BID.forEach(function(line) {
                var lineNbr = line.lineNbr;  // Composite key for lookups
                var displayNum = getDisplayNumber(lineNbr);  // Number only for display
                var lineDesc = line.lineDesc;
                var patternPreview = generatePatternPreview(line);

                html += '<div class="dropdown-option" onclick="selectDropdownOption(\'' + id + '\', \'' + lineNbr + '\', \'' + lineDesc + '\')">' +
                    '<span class="line-info">Line ' + displayNum + ' (' + lineDesc + ')</span>' +
                    patternPreview +
                '</div>';
            });
            
            optionsContainer.innerHTML = html;
        });
    }
    
    // Close dropdowns when clicking outside
    document.addEventListener('click', function(e) {
        if (!e.target.closest('.custom-dropdown')) {
            var allOptions = document.querySelectorAll('.dropdown-options');
            for (var i = 0; i < allOptions.length; i++) {
                allOptions[i].classList.remove('show');
            }
        }
    });

    function showManualComparison() {
    const lineA = document.getElementById('manualCompareLineA').value;
    const lineB = document.getElementById('manualCompareLineB').value;
    const lineC = document.getElementById('manualCompareLineC').value;
    const lineD = document.getElementById('manualCompareLineD').value;
    const lineE = document.getElementById('manualCompareLineE').value;

    // Build array of selected lines (at least 2 required)
    const selectedLines = [lineA, lineB, lineC, lineD, lineE].filter(l => l !== '');

    if (selectedLines.length < 2) {
        alert('Please select at least 2 lines to compare');
        return;
    }

    // Check for duplicates
    const uniqueLines = [...new Set(selectedLines)];
    if (uniqueLines.length !== selectedLines.length) {
        alert('Please select different lines (no duplicates)');
        return;
    }

    // Get data for all selected lines
    const linesData = [];
    for (const lineNbr of selectedLines) {
        const calData = ALL_LINES_CALENDAR[lineNbr];
        const lineInfo = ANNUAL_BID.find(l => l.lineNbr === lineNbr);
        if (!calData || !lineInfo) {
            alert(swapDataReady() ? `Line ${getDisplayNumber(lineNbr)} was not found in this bid year.` : 'Line patterns are still loading. Try again in a moment.');
            return;
        }
        linesData.push({
            nbr: lineNbr,
            desc: lineInfo.lineDesc,
            cal: calData
        });
    }

    // Build comparison view - use dynamic bid year
    const bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;
    const months = [
        { name: 'APRIL', year: bidYear, month: 3 },
        { name: 'MAY', year: bidYear, month: 4 },
        { name: 'JUNE', year: bidYear, month: 5 },
        { name: 'JULY', year: bidYear, month: 6 },
        { name: 'AUGUST', year: bidYear, month: 7 },
        { name: 'SEPTEMBER', year: bidYear, month: 8 },
        { name: 'OCTOBER', year: bidYear, month: 9 },
        { name: 'NOVEMBER', year: bidYear, month: 10 },
        { name: 'DECEMBER', year: bidYear, month: 11 },
        { name: 'JANUARY', year: bidYear + 1, month: 0 },
        { name: 'FEBRUARY', year: bidYear + 1, month: 1 },
        { name: 'MARCH', year: bidYear + 1, month: 2 }
    ];

    const titleParts = linesData.map(l => `Line ${getDisplayNumber(l.nbr)} (${l.desc})`).join(' vs ');
    let html = `<div style="text-align:center; color:#4ecca3; font-weight:bold; margin-bottom:10px; font-size:12px;">${titleParts} | April ${bidYear} - March ${bidYear + 1}</div>`;
    html += '<div class="manual-compare-container">';

    const dayNames = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

    months.forEach(m => {
        const lastDay = new Date(m.year, m.month + 1, 0);
        const daysInMonth = lastDay.getDate();

        html += '<div class="manual-compare-month">';
        html += `<div class="manual-compare-label">${m.name}</div>`;
        html += '<div class="manual-compare-data">';

        // Combined day/dow row
        html += '<div class="manual-compare-row">';
        for (let day = 1; day <= 31; day++) {
            const cellClass = day <= daysInMonth ? 'manual-compare-cell day-dow' : 'manual-compare-cell day-dow empty';
            if (day <= daysInMonth) {
                const date = new Date(m.year, m.month, day);
                const dow = dayNames[date.getDay()];
                html += `<div class="${cellClass}">${day}<br>${dow}</div>`;
            } else {
                html += `<div class="${cellClass}"></div>`;
            }
        }
        html += '</div>';

        // Row for each selected line
        linesData.forEach(lineData => {
            html += '<div class="manual-compare-row">';
            for (let day = 1; day <= 31; day++) {
                if (day <= daysInMonth) {
                    const dateKey = `${m.year}-${m.month + 1}-${day}`;
                    const dayData = lineData.cal.days[dateKey] || { s: '--', b: 0 };
                    const holiday = HOLIDAYS[dateKey];
                    const isBalanceDay = dayData.b === 1;
                    const isOffDay = (dayData.s === '--' || dayData.s === '-' || !dayData.s);

                    let bgColor = '#FFFFFF';
                    let textColor = '#000';
                    let classes = 'manual-compare-cell';

                    if (isBalanceDay) {
                        bgColor = '#FF0000';
                        textColor = '#FFFFFF';
                    } else if (!isOffDay) {
                        bgColor = '#FFC000';
                        textColor = '#000';
                    } else {
                        classes += ' off-day';
                    }

                    if (dayData.b === 2) { bgColor = LYB_BG; textColor = '#FFFFFF'; classes = 'manual-compare-cell'; }
                    let style = `background:${bgColor}; color:${textColor};`;
                    if (holiday) style += ' border: 2px solid #e94560;';

                    html += `<div class="${classes}" style="${style}"${dayData.b === 2 ? ' title="Leap Year Balance day off"' : ''}>${dayData.b === 2 ? 'LYB' : dayData.s}</div>`;
                } else {
                    html += '<div class="manual-compare-cell empty"></div>';
                }
            }
            html += '</div>';
        });

        html += '</div></div>';
    });

    html += '</div>';

    document.getElementById('manualCompareContent').innerHTML = html;
    document.getElementById('manualCompareView').style.display = 'block';
}

    function clearManualComparison() {
    // Clear hidden inputs
    document.getElementById('manualCompareLineA').value = '';
    document.getElementById('manualCompareLineB').value = '';
    document.getElementById('manualCompareLineC').value = '';
    document.getElementById('manualCompareLineD').value = '';
    document.getElementById('manualCompareLineE').value = '';
    
    // Reset dropdown displays and text inputs
    const dropdowns = [
        { id: 'A', placeholder: 'Select Line' },
        { id: 'B', placeholder: 'Select Line' },
        { id: 'C', placeholder: '(optional)' },
        { id: 'D', placeholder: '(optional)' },
        { id: 'E', placeholder: '(optional)' }
    ];
    dropdowns.forEach(d => {
        const selected = document.querySelector('#dropdown' + d.id + ' .dropdown-selected');
        if (selected) {
            selected.innerHTML = '<span>' + d.placeholder + '</span><span style="margin-left:auto;color:#4ecca3;">▼</span>';
        }
        const input = document.getElementById('lineInput' + d.id);
        if (input) {
            input.value = '';
            input.style.borderColor = '#4ecca3';
        }
    });
    
    document.getElementById('manualCompareView').style.display = 'none';
    document.getElementById('manualCompareContent').innerHTML = '';
}

    function printManualComparison() {
    const lineA = document.getElementById('manualCompareLineA').value;
    const lineB = document.getElementById('manualCompareLineB').value;
    const lineC = document.getElementById('manualCompareLineC').value;
    const lineD = document.getElementById('manualCompareLineD').value;
    const lineE = document.getElementById('manualCompareLineE').value;
    const selectedLines = [lineA, lineB, lineC, lineD, lineE].filter(l => l !== '');
    
    const titleParts = selectedLines.map(nbr => {
        const lineData = ANNUAL_BID.find(l => l.lineNbr === nbr);
        return `Line ${getDisplayNumber(nbr)} (${lineData ? lineData.lineDesc : nbr})`;
    }).join(' vs ');
    
    const content = document.getElementById('manualCompareContent').innerHTML;
    if (!content) { alert('Click Compare Lines first, then Print.'); return; }

    const printWindow = openPrintWindow();
    if (!printWindow) return;
    printWindow.document.write(`
        <!DOCTYPE html>
        <html>
        <head>
            <title>${titleParts} Comparison</title>
            <style>
                * { box-sizing: border-box; margin: 0; padding: 0; }
                html, body { height: 100%; width: 100%; margin: 0; padding: 0; }
                body {
                    font-family: Arial, sans-serif;
                    padding: 5px;
                    display: flex;
                    flex-direction: column;
                    -webkit-print-color-adjust: exact !important;
                    print-color-adjust: exact !important;
                }
                body > div:first-child { flex-shrink: 0; color: #000 !important; }
                .manual-compare-container { display: flex; flex-direction: column; flex: 1; height: 100%; }
                .manual-compare-month { display: flex; margin-bottom: 0px; page-break-inside: avoid; flex: 1; }
                .manual-compare-label { width: 50px; font-size: 7px; font-weight: bold; text-align: center; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
                .manual-compare-data { flex: 1; display: flex; flex-direction: column; gap: 0px; min-width: 0; }
                .manual-compare-row { display: grid; grid-template-columns: repeat(31, 1fr); gap: 0px; width: 100%; }
                .manual-compare-cell { height: 9px; font-size: 6px; border: 0.5px solid #666; display: flex; align-items: center; justify-content: center; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; position: relative; overflow: hidden; }
                .manual-compare-cell.day-dow { height: 12px; font-size: 5px; background: #ddd; font-weight: bold; line-height: 1.1; flex-direction: column; padding: 1px 0; }
                .manual-compare-cell.empty { background: #1a1a2e; border-color: #1a1a2e; }
                .manual-compare-cell.off-day::after { content: ''; position: absolute; top: 1px; right: 1px; width: 3px; height: 3px; background: #00DD00; border-radius: 50%; border: 1px solid #00AA00; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
                @page { size: landscape; margin: 0.15in; }
                @media print {
                    html, body { height: 100% !important; margin: 0 !important; padding: 0 !important; }
                    body { padding: 0px; display: flex !important; flex-direction: column !important; max-height: calc(100vh - 0.3in); }
                    body > div:first-child { flex-shrink: 0 !important; color: #000 !important; margin-bottom: 3px !important; }
                    .manual-compare-container { flex: 1 !important; display: flex !important; flex-direction: column !important; max-height: calc(100vh - 0.5in); overflow: hidden; }
                    .manual-compare-month { flex: 1 !important; min-height: 0; }
                }
            </style>
        </head>
        <body>
            ${content}
        </body>
        </html>
    `);
    printWindow.document.close();
    printWindow.focus();
    setTimeout(() => printWindow.print(), 250);
}

    function renderCompatibilityGrid(pairs, isSsom) {
        if (pairs.length === 0) {
            return '<div style="color:#888; font-size:12px; padding:15px; background:#0f3460; border-radius:5px;">No valid swap combinations found.</div>';
        }

        var linesSet = new Set();
        pairs.forEach(function(p) {
            linesSet.add(p.lineA.lineNbr);
            linesSet.add(p.lineB.lineNbr);
        });
        var lines = Array.from(linesSet).sort(function(a,b) { return parseInt(a) - parseInt(b); });

        var matrix = {};
        lines.forEach(function(line) {
            matrix[line] = {};
            lines.forEach(function(otherLine) {
                matrix[line][otherLine] = false;
            });
        });

        pairs.forEach(function(p) {
            matrix[p.lineA.lineNbr][p.lineB.lineNbr] = true;
            matrix[p.lineB.lineNbr][p.lineA.lineNbr] = true;
        });

        var html = '<div style="overflow-x:auto; max-height:500px; overflow-y:auto; border-radius:5px; background:#1a1a2e;">';
        html += '<table style="border-collapse:collapse; font-size:10px; margin:0 auto; position:relative;">';
        html += '<tr><th style="position:sticky; left:0; top:0; z-index:30; padding:5px 8px; border:1px solid #333; background:#16213e; color:#4ecca3; font-weight:bold; white-space:nowrap; box-shadow:2px 0 5px rgba(0,0,0,0.3);">Line</th>';
        lines.forEach(function(line) {
            var lineData = ANNUAL_BID.find(function(l) { return l.lineNbr === line; });
            var lineDesc = lineData ? lineData.lineDesc : line;
            html += '<th title="Line ' + getDisplayNumber(line) + ' (' + lineDesc + ')" style="position:sticky; top:0; z-index:20; padding:3px 2px; border:1px solid #333; background:#16213e; color:#4ecca3; font-weight:bold; min-width:24px; max-width:24px; font-size:10px; line-height:1.1; text-align:center;">' + getDisplayNumber(line) + '</th>';
        });
        html += '</tr>';
        lines.forEach(function(lineA) {
            var lineDataA = ANNUAL_BID.find(function(l) { return l.lineNbr === lineA; });
            var lineDescA = lineDataA ? lineDataA.lineDesc : lineA;
            html += '<tr><td style="position:sticky; left:0; z-index:10; padding:5px 8px; border:1px solid #333; background:#16213e; color:#4ecca3; font-weight:bold; white-space:nowrap; box-shadow:2px 0 5px rgba(0,0,0,0.3);">Line ' + getDisplayNumber(lineA) + ' (' + lineDescA + ')</td>';
            lines.forEach(function(lineB) {
                var isCompatible = matrix[lineA][lineB];
                var isSameLine = lineA === lineB;
                var bgColor = isSameLine ? '#0a0a0a' : (isCompatible ? '#2d5016' : '#1a1a2e');
                var text = isSameLine ? '—' : (isCompatible ? '✓' : '');
                var textColor = isCompatible ? '#4ecca3' : '#555';
                var tip = isCompatible ? ' title="Line ' + getDisplayNumber(lineA) + ' and Line ' + getDisplayNumber(lineB) + ' can swap. Click to open Line ' + getDisplayNumber(lineA) + ' in Your Edit with Auto-Swap ready." onclick="openAutoSwapFromCompare(\'' + lineA + '\', \'' + lineB + '\')"' : '';
                html += '<td' + tip + ' style="padding:4px 2px; border:1px solid #333; background:' + bgColor + '; color:' + textColor + '; text-align:center; font-weight:bold; font-size:13px; min-width:24px; max-width:24px;' + (isCompatible ? ' cursor:pointer;' : '') + '">' + text + '</td>';
            });
            html += '</tr>';
        });
        html += '</table></div>';
        return html;
    }

    function showSwapCategory(category) {
        currentSwapCategory = category;
        ['fiveSevenOff', 'twoDayPickup'].forEach(function(cat) {
            var btn = document.getElementById('btn-' + cat);
            if (btn) { btn.style.background = cat === category ? '#4ecca3' : '#0f3460'; btn.style.color = cat === category ? '#1a1a2e' : '#eee'; }
        });
        if (!swapDataReady()) {
            document.getElementById('swapCompareContent').innerHTML =
                '<div style="color:#f0a500; font-size:13px; padding:20px; background:#0f3460; border-radius:6px; text-align:center;">⏳ Loading line patterns… this fills in by itself in a moment.</div>';
            waitForSwapData();
            return;
        }
        var results = analyzeSwapPairs();
        var catRes = results[category];
        var html = renderExampleDiagram(category);
        html += '<div style="font-size:10px; color:#888; margin-bottom:15px;"><span style="color:#4ecca3;">✓ = Lines are compatible for this swap type (8-hour rest rule enforced). Click a ✓ to set it up in Your Edit with ⚡ Auto-Swap.</span></div>';
        html += '<div style="margin-bottom:30px;"><h4 style="color:#e94560; margin-bottom:10px; font-size:14px;">SSOM Lines Compatibility Grid</h4>';
        html += renderCompatibilityGrid(catRes.ssom, true);
        html += '</div>';
        html += '<div><h4 style="color:#e94560; margin-bottom:10px; font-size:14px;">SOM Lines Compatibility Grid</h4>';
        html += renderCompatibilityGrid(catRes.som, false);
        html += '</div>';
        document.getElementById('swapCompareContent').innerHTML = html;
    }

    function showSwapCompare() { swapAnalysisCache = null; populateManualCompareDropdowns(); showSwapCategory('fiveSevenOff'); document.getElementById('swapCompareModal').classList.add('show'); }

    // If Compare is opened before the line data has loaded, fill it in as soon as the data arrives
    let swapDataTimer = null;
    function waitForSwapData() {
        if (swapDataTimer) return;
        swapDataTimer = setInterval(function () {
            const open = document.getElementById('swapCompareModal').classList.contains('show');
            if (!open) { clearInterval(swapDataTimer); swapDataTimer = null; return; }
            if (swapDataReady()) {
                clearInterval(swapDataTimer); swapDataTimer = null;
                swapAnalysisCache = null;
                populateManualCompareDropdowns();
                showSwapCategory(currentSwapCategory);
            }
        }, 400);
    }
    // New patterns loaded (upload or refresh): re-run the analysis next time it's shown
    window.addEventListener('patternsLoaded', function () { swapAnalysisCache = null; });

    // From the Compare grid: open Your Edit on line A with line B added and Auto-Swap open
    // =====================================================================
    // SWAP MATCHES - from a line's popup: every compatible 5/7 and 2-Day
    // Pickup partner for that line, side by side on the 12-day pattern
    // =====================================================================
    function swapMatchesFor(lineKey) {
        const res = analyzeSwapPairs();
        const out = { fiveSeven: [], twoDay: [] };
        const seen57 = {}, seen2 = {};
        ['ssom', 'som'].forEach(function (g) {
            res.fiveSevenOff[g].forEach(function (e) {
                const iAmA = e.lineA.lineNbr === lineKey, iAmB = e.lineB.lineNbr === lineKey;
                if (!iAmA && !iAmB) return;
                const P = iAmA ? e.lineB : e.lineA;
                if (seen57[P.lineNbr]) return;
                seen57[P.lineNbr] = true;
                out.fiveSeven.push({
                    me: iAmA ? e.lineA : e.lineB, partner: P,
                    // trade 2-day blocks: I take their 2-day block, they take mine
                    take2: (iAmA ? e.aPicksUp : e.bPicksUp).days, give2: (iAmA ? e.bPicksUp : e.aPicksUp).days,
                    // trade 3-day blocks: I take their 3-day block, they take mine
                    take3: (iAmA ? e.bOwn3Day : e.aOwn3Day).days, give3: (iAmA ? e.aOwn3Day : e.bOwn3Day).days
                });
            });
            res.twoDayPickup[g].forEach(function (e) {
                const iAmA = e.lineA.lineNbr === lineKey, iAmB = e.lineB.lineNbr === lineKey;
                if (!iAmA && !iAmB) return;
                const P = iAmA ? e.lineB : e.lineA;
                if (seen2[P.lineNbr]) return;
                seen2[P.lineNbr] = true;
                out.twoDay.push({
                    me: iAmA ? e.lineA : e.lineB, partner: P,
                    mine: (iAmA ? e.blockA : e.blockB).days, theirs: (iAmA ? e.blockB : e.blockA).days,
                    run: e.combined
                });
            });
        });
        const bidders = getLineToBidder();
        function sortKey(m) { return (bidders[m.partner.lineNbr] ? 1000 : 0) + (parseInt(m.partner.lineNbr, 10) || 0); }
        out.fiveSeven.sort(function (a, b) { return sortKey(a) - sortKey(b); });
        out.twoDay.sort(function (a, b) { return sortKey(a) - sortKey(b); });
        return out;
    }

    function showSwapMatches(lineKey) {
        lineKey = lineKey || currentCalendarLine;
        if (!lineKey) return;
        if (!swapDataReady()) { alert('The line patterns are still loading. Try again in a few seconds.'); return; }
        const line = ANNUAL_BID.find(function (l) { return l.lineNbr === lineKey; });
        if (!line) { alert('Line ' + lineKey + ' was not found.'); return; }
        const w = openPrintWindow('');
        if (!w) return;

        const m = swapMatchesFor(lineKey);
        const bidders = getLineToBidder();
        const bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;
        const esc = function (t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); };
        const num = function (l) { return l.lineNumber || getDisplayNumber(l.lineNbr); };
        const isOffCode = function (v) { return !v || v === '--' || v === '-'; };
        const workSet = function (l) { const s = []; for (let i = 0; i < 12; i++) if (!isOffCode(l.days[i])) s.push(i); return s; };
        const offColor = (function () { for (let i = 0; i < 12; i++) if (isOffCode(line.days[i])) return getColorForCode(line.dayCodes[i]); return '#00FF00'; })();
        const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

        function cell(text, bg, fg, moved) {
            return '<td class="c' + (moved ? ' moved' : '') + '" style="background:' + bg + ';color:' + fg + ';">' + esc(text) + '</td>';
        }
        // A line's 12-day pattern as it is
        function patternRow(label, l, outline, cls) {
            let h = '<tr class="' + (cls || '') + '"><th class="rl">' + label + '</th>';
            for (let i = 0; i < 12; i++) {
                const v = l.days[i] || '--';
                h += cell(isOffCode(v) ? '--' : v, getColorForCode(l.dayCodes[i]), needsLightText(l.dayCodes[i]) ? '#fff' : '#000', outline.indexOf(i) !== -1);
            }
            return h + '</tr>';
        }
        // A line after the swap: works (own - give) + take; taken days use the other line's shift
        function afterRow(label, own, other, give, take, cls) {
            const ownWork = workSet(own);
            let h = '<tr class="' + (cls || '') + '"><th class="rl">' + label + '</th>';
            for (let i = 0; i < 12; i++) {
                const works = (ownWork.indexOf(i) !== -1 && give.indexOf(i) === -1) || take.indexOf(i) !== -1;
                const moved = give.indexOf(i) !== -1 || take.indexOf(i) !== -1;
                if (!works) { h += cell('--', offColor, '#000', moved); continue; }
                const src = take.indexOf(i) !== -1 ? other : own;
                h += cell(src.days[i], getColorForCode(src.dayCodes[i]), needsLightText(src.dayCodes[i]) ? '#fff' : '#000', moved);
            }
            return h + '</tr>';
        }
        function daysText(arr) { return arr.slice().sort(function (a, b) { return a - b; }).map(function (d) { return d + 1; }).join(', '); }
        function runText(arr) { return arr.map(function (d) { return d + 1; }).join(', '); }
        function headRow() {
            let h = '<tr><th class="rl"></th>';
            for (let i = 0; i < 12; i++) h += '<th class="dn">' + (i + 1) + '<span>' + MON[3] + ' ' + (i + 1) + '</span></th>';
            return h + '</tr>';
        }
        function statusHTML(l) {
            const b = bidders[l.lineNbr];
            return b ? '<span class="st taken">Taken by ' + esc(b) + '</span>' : '<span class="st avail">Available</span>';
        }
        function wdHTML(l) {
            const n = typeof getLineWorkDays === 'function' ? getLineWorkDays(l.lineNbr) : null;
            return n ? '<span class="wd">' + n + ' work days</span>' : '';
        }

        const meLbl = 'Line ' + num(line);
        function card57(x) {
            const pL = 'Line ' + num(x.partner), taken = !!bidders[x.partner.lineNbr];
            const after2 = workSet(x.me).filter(function (d) { return x.give2.indexOf(d) === -1; }).concat(x.take2);
            const after3 = workSet(x.me).filter(function (d) { return x.give3.indexOf(d) === -1; }).concat(x.take3);
            return '<div class="card' + (taken ? ' is-taken' : '') + '">' +
                '<div class="ch"><b>' + esc(meLbl) + ' &times; ' + esc(pL) + '</b>' + statusHTML(x.partner) + wdHTML(x.partner) + '</div>' +
                '<div class="opts"><button class="opt on" data-show="t2">Trade 2-day blocks</button><button class="opt" data-show="t3">Trade 3-day blocks</button></div>' +
                '<table>' + headRow() +
                '<tr class="sec"><td colspan="13">As bid</td></tr>' +
                patternRow(esc(meLbl), x.me, [], 'me') + patternRow(esc(pL), x.partner, [], 'pt') +
                '<tr class="sec t2"><td colspan="13">After the swap, every cycle (red outline = days that change)</td></tr>' +
                afterRow(esc(meLbl), x.me, x.partner, x.give2, x.take2, 'me t2') + afterRow(esc(pL), x.partner, x.me, x.take2, x.give2, 'pt t2') +
                '<tr class="sec t3" style="display:none"><td colspan="13">After the swap, every cycle (red outline = days that change)</td></tr>' +
                afterRow(esc(meLbl), x.me, x.partner, x.give3, x.take3, 'me t3" style="display:none') + afterRow(esc(pL), x.partner, x.me, x.take3, x.give3, 'pt t3" style="display:none') +
                '</table>' +
                '<div class="note t2">You work days <b>' + daysText(after2) + '</b> and have 7 days off. You pick up their days ' + daysText(x.take2) + '; they pick up your days ' + daysText(x.give2) + '.</div>' +
                '<div class="note t3" style="display:none">You work days <b>' + daysText(after3) + '</b> and have 7 days off. You pick up their days ' + daysText(x.take3) + '; they pick up your days ' + daysText(x.give3) + '.</div>' +
                '<div class="act"><button class="go" data-a="' + esc(line.lineNbr) + '" data-b="' + esc(x.partner.lineNbr) + '" data-type="57">&#9889; Auto-Swap in Your Edit</button></div>' +
                '</div>';
        }
        function card2(x) {
            const pL = 'Line ' + num(x.partner), taken = !!bidders[x.partner.lineNbr];
            return '<div class="card' + (taken ? ' is-taken' : '') + '">' +
                '<div class="ch"><b>' + esc(meLbl) + ' &times; ' + esc(pL) + '</b>' + statusHTML(x.partner) + wdHTML(x.partner) + '</div>' +
                '<div class="opts"><button class="opt on" data-show="t2">Your turn</button><button class="opt" data-show="t3">Their turn</button></div>' +
                '<table>' + headRow() +
                '<tr class="sec"><td colspan="13">As bid (your 2-day week and theirs sit side by side: days ' + runText(x.run) + ')</td></tr>' +
                patternRow(esc(meLbl), x.me, [], 'me') + patternRow(esc(pL), x.partner, [], 'pt') +
                '<tr class="sec t2"><td colspan="13">Your turn: you work all 4 days, they are off (red outline = days that change)</td></tr>' +
                afterRow(esc(meLbl), x.me, x.partner, [], x.theirs, 'me t2') + afterRow(esc(pL), x.partner, x.me, x.theirs, [], 'pt t2') +
                '<tr class="sec t3" style="display:none"><td colspan="13">Their turn: they work all 4 days, you are off (red outline = days that change)</td></tr>' +
                afterRow(esc(meLbl), x.me, x.partner, x.mine, [], 'me t3" style="display:none') + afterRow(esc(pL), x.partner, x.me, [], x.mine, 'pt t3" style="display:none') +
                '</table>' +
                '<div class="note">Cycles take turns all year: one 12-day cycle you work days ' + runText(x.run) + ' and they are off, the next cycle they work all 4 and you are off. It comes out even.</div>' +
                '<div class="act"><button class="go" data-a="' + esc(line.lineNbr) + '" data-b="' + esc(x.partner.lineNbr) + '" data-type="2d">&#9889; Auto-Swap in Your Edit</button></div>' +
                '</div>';
        }
        function listHTML(arr, fn, what) {
            if (!arr.length) return '<div class="empty">No ' + what + ' matches for ' + esc(meLbl) + ' (' + esc(line.lineDesc) + ').</div>';
            const av = arr.filter(function (x) { return !bidders[x.partner.lineNbr]; }).length;
            return '<div class="count">' + arr.length + ' ' + (arr.length === 1 ? 'match' : 'matches') + ': ' + av + ' available, ' + (arr.length - av) + ' taken. Available lines are listed first.</div>' + arr.map(fn).join('');
        }

        const css = 'body{font-family:Arial,sans-serif;background:#0f172a;color:#e5e7eb;margin:0;padding:16px 20px;}' +
            'h1{margin:0 0 4px;color:#e94560;font-size:22px;}' +
            '.sub{color:#9ca3af;font-size:13px;margin-bottom:12px;}' +
            '.tabs{display:flex;gap:8px;margin:10px 0 14px;}' +
            '.tab{padding:9px 16px;border:none;border-radius:6px;background:#334155;color:#fff;font-weight:bold;cursor:pointer;font-size:14px;}' +
            '.tab.on{background:#7c3aed;}' +
            '.count{color:#9ca3af;font-size:13px;margin-bottom:10px;}' +
            '.card{background:#1e293b;border:1px solid #334155;border-radius:10px;padding:12px 14px;margin-bottom:14px;}' +
            '.card.is-taken{opacity:.78;}' +
            '.ch{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:8px;font-size:15px;}' +
            '.st{font-size:12px;padding:3px 9px;border-radius:10px;font-weight:bold;}' +
            '.st.avail{background:#14532d;color:#86efac;}.st.taken{background:#4b5563;color:#f3f4f6;}' +
            '.wd{font-size:12px;color:#9ca3af;}' +
            '.opts{display:flex;gap:6px;margin-bottom:8px;}' +
            '.opt{padding:5px 11px;border:1px solid #475569;background:#0f172a;color:#cbd5e1;border-radius:5px;cursor:pointer;font-size:12px;}' +
            '.opt.on{background:#2563eb;border-color:#2563eb;color:#fff;font-weight:bold;}' +
            'table{border-collapse:collapse;width:100%;table-layout:fixed;}' +
            'th.rl{width:90px;text-align:left;font-size:12px;color:#e5e7eb;padding-right:6px;white-space:nowrap;}' +
            'tr.me th.rl{color:#7dd3fc;}tr.pt th.rl{color:#fdba74;}' +
            'th.dn{font-size:12px;color:#9ca3af;font-weight:normal;padding-bottom:3px;}th.dn span{display:block;font-size:9px;color:#64748b;}' +
            'td.c{text-align:center;font-size:12px;font-weight:bold;padding:5px 1px;border:1px solid #0f172a;}' +
            'td.c.moved{outline:3px solid #ef4444;outline-offset:-3px;}' +
            'tr.sec td{font-size:11px;color:#9ca3af;padding:7px 0 3px;}' +
            '.note{font-size:13px;color:#cbd5e1;margin-top:8px;}' +
            '.act{margin-top:10px;}.go{padding:7px 14px;border:none;border-radius:6px;background:#7c3aed;color:#fff;font-weight:bold;cursor:pointer;}' +
            '.empty{padding:20px;color:#9ca3af;font-style:italic;}' +
            '.legend{font-size:12px;color:#9ca3af;margin-top:4px;}' +
            CREW.backCss() +
            '@media print{body{background:#fff;color:#000}.tabs,.opts,.act{display:none}.card{border:1px solid #999;page-break-inside:avoid}.pane{display:block!important}}';

        const script =
            'function showTab(t){document.querySelectorAll(".pane").forEach(function(p){p.style.display=p.id===t?"block":"none";});' +
            'document.querySelectorAll(".tab").forEach(function(b){b.classList.toggle("on",b.getAttribute("data-tab")===t);});}' +
            'document.addEventListener("click",function(e){var o=e.target.closest(".opt");if(o){var c=o.closest(".card"),k=o.getAttribute("data-show");' +
            'c.querySelectorAll(".opt").forEach(function(b){b.classList.toggle("on",b===o);});' +
            'c.querySelectorAll(".t2,.t3").forEach(function(r){r.style.display=r.classList.contains(k)?"":"none";});' +
            'var g=c.querySelector(".go");if(g&&g.getAttribute("data-type")!=="2d")g.setAttribute("data-type",k==="t3"?"57-3":"57");return;}' +
            'var b=e.target.closest(".go");if(!b)return;var op=window.opener;' +
            'if(!op||op.closed||typeof op.buildYearOverviewHTML!=="function"){alert("Go back to the main Polish Bid page and open Swap Matches again. (The main page was closed or moved.)");return;}' +
            'var html=op.buildYearOverviewHTML(b.getAttribute("data-a"));if(!html)return;' +
            'try{sessionStorage.setItem("yourEditAutoSwap",JSON.stringify({line:b.getAttribute("data-a"),partner:b.getAttribute("data-b"),type:b.getAttribute("data-type")}));}catch(x){}' +
            'var u=URL.createObjectURL(new Blob([html],{type:"text/html;charset=utf-8"}));var w=window.open(u,"_blank");' +
            'if(!w){try{sessionStorage.removeItem("yourEditAutoSwap");}catch(x){}alert("Your browser blocked the new tab. Allow pop-ups for this site and try again.");}});';

        const title = 'Swap Matches - Line ' + num(line) + ' ' + line.lineDesc;
        const doc = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + esc(title) + '</title><style>' + css + '</style></head><body>' +
            '<button class="backtop" onclick="window.close(); setTimeout(function(){ if (!window.closed) alert(\'To go back, close this tab (click the X on this tab at the top of your browser).\'); }, 300);">&#9664; Back to the bid page</button>' +
            '<h1>&#128260; Swap Matches: Line ' + esc(num(line)) + ' (' + esc(line.lineDesc) + ') ' + statusHTML(line) + '</h1>' +
            '<div class="sub">' + bidYear + '-' + (bidYear + 1) + ' bid. Each match shows your line next to theirs on the 12-day pattern, and how both lines look after the swap. ' +
            line.lineDesc + ' lines only match other ' + line.lineDesc + ' lines. The pattern repeats all year: day 1 is Apr 1, Apr 13, Apr 25 and so on.</div>' +
            '<div class="tabs"><button class="tab on" data-tab="p57" onclick="showTab(\'p57\')">5 On / 7 Off (' + m.fiveSeven.length + ')</button>' +
            '<button class="tab" data-tab="p2d" onclick="showTab(\'p2d\')">2-Day Pickup (' + m.twoDay.length + ')</button>' +
            '<button class="tab" onclick="window.print()" style="margin-left:auto;background:#475569;">&#128424; Print</button></div>' +
            '<div class="pane" id="p57"><div class="legend">5 On / 7 Off: you each trade a block so both of you work 5 days in a row, then get 7 days off. Every match can be done two ways. Use the buttons on each card to see both.</div><br>' + listHTML(m.fiveSeven, card57, '5 On / 7 Off') + '</div>' +
            '<div class="pane" id="p2d" style="display:none"><div class="legend">2-Day Pickup: your 2-day week and theirs are back to back. You take turns working all 4 days while the other is off.</div><br>' + listHTML(m.twoDay, card2, '2-Day Pickup') + '</div>' +
            '<script>' + script + '<\/script></body></html>';
        w.document.open();
        w.document.write(doc);
        w.document.close();
    }

    // =====================================================================
    // CREW LIBRARY - one self-contained copy of the "who works with whom"
    // math, the Auto-Swap engine (same rules as Your Edit) and the plan
    // reader. Used by the main page, the Who Works With Whom tab and the
    // Your Edit page (each gets its own copy via crewLib.toString()).
    // Nothing here reads or writes Firebase.
    // =====================================================================
    function crewLib() {
        var OFF = ['--', '-', '', 'OFF', 'VAC', 'HOL', 'PPT', 'PTD', 'SW-OFF', 'SWAP-OFF', 'COMP-OFF'];
        var RELIEF = 9;
        function isOff(c) { return c === null || c === undefined || OFF.indexOf(String(c).trim().toUpperCase()) !== -1; }
        // start hour of a 12-hour shift (null = off). Relief XX/XXX and anything without a time = 09:00
        function startOf(c) {
            if (isOff(c)) return null;
            c = String(c).trim();
            if (c.indexOf('XX') === 0) return RELIEF;
            var m = c.match(/[EAMP]([0-9]{2})/);
            return m ? parseInt(m[1], 10) : RELIEF;
        }
        // A vs B over the year (arrays of start hours, null = off)
        function pairCore(A, B, holSet, wantDays) {
            var n = A.length, days = 0, same = 0, hours = 0, hol = 0, st = wantDays ? [] : null;
            for (var i = 0; i < n; i++) {
                var a = A[i], b = B[i], both = a !== null && b !== null;
                if (both) { days++; if (holSet && holSet[i]) hol++; }
                var ov = 0;
                if (a !== null) {
                    var s1 = i * 24 + a;
                    for (var j = i - 1; j <= i + 1; j++) {
                        if (j < 0 || j >= n || B[j] === null) continue;
                        var s2 = j * 24 + B[j];
                        var o = Math.min(s1 + 12, s2 + 12) - Math.max(s1, s2);
                        if (o > 0) ov += o;
                    }
                    hours += ov;
                    if (ov >= 1) same++;
                }
                if (st) st.push(a !== null && ov >= 1 ? 'H' : both ? 'D' : a !== null ? 'm' : b !== null ? 't' : '.');
            }
            return { days: days, same: same, hours: hours, hol: hol, st: st ? st.join('') : '' };
        }

        // ---- Auto-Swap, same rules as Your Edit (patterns/days given as start hours) ----
        function restOK(sa, sb) { if (sa === null || sb === null) return true; return 12 + sb - sa >= 8; }
        function runs(daySet) {
            var s = {}, out = [];
            daySet.forEach(function (d) { s[d] = true; });
            if (daySet.length === 12) return [daySet.slice().sort(function (a, b) { return a - b; })];
            daySet.forEach(function (st) {
                if (s[(st + 11) % 12]) return;
                var r = [st], j = (st + 1) % 12;
                while (s[j]) { r.push(j); j = (j + 1) % 12; }
                out.push(r);
            });
            return out;
        }
        function patWork(p) { var w = []; for (var i = 0; i < 12; i++) if (p[i] !== null) w.push(i); return w; }
        function blocks(p, n) { return runs(patWork(p)).filter(function (r) { return r.length === n; }); }
        function cyclicRestOK(p) { for (var i = 0; i < 12; i++) if (!restOK(p[i], p[(i + 1) % 12])) return false; return true; }
        function singleRun(p, len) { var r = runs(patWork(p)); return r.length === 1 && r[0].length === len; }
        function allOff(p, idx) { return idx.every(function (i) { return p[i] === null; }); }
        function swapOptions(mine, theirs) {
            var out = [];
            if (!mine || !theirs || mine.length !== 12 || theirs.length !== 12) return out;
            blocks(mine, 3).forEach(function (X) {
                blocks(theirs, 3).forEach(function (Y) {
                    if (!allOff(mine, Y) || !allOff(theirs, X)) return;
                    var nm = mine.slice(), nt = theirs.slice();
                    X.forEach(function (i) { nm[i] = null; nt[i] = mine[i]; });
                    Y.forEach(function (i) { nt[i] = null; nm[i] = theirs[i]; });
                    if (singleRun(nm, 5) && singleRun(nt, 5) && cyclicRestOK(nm) && cyclicRestOK(nt)) out.push({ type: '57-3', give: X, take: Y });
                });
            });
            blocks(mine, 2).forEach(function (X) {
                blocks(theirs, 2).forEach(function (Y) {
                    if (!allOff(mine, Y) || !allOff(theirs, X)) return;
                    var nm = mine.slice(), nt = theirs.slice();
                    X.forEach(function (i) { nm[i] = null; nt[i] = mine[i]; });
                    Y.forEach(function (i) { nt[i] = null; nm[i] = theirs[i]; });
                    if (singleRun(nm, 5) && singleRun(nt, 5) && cyclicRestOK(nm) && cyclicRestOK(nt)) out.push({ type: '57', give: X, take: Y });
                    var both = runs(X.concat(Y));
                    if (both.length === 1 && both[0].length === 4) {
                        var m1 = mine.slice(), t2 = theirs.slice();
                        Y.forEach(function (i) { m1[i] = theirs[i]; });
                        X.forEach(function (i) { t2[i] = mine[i]; });
                        if (cyclicRestOK(m1) && cyclicRestOK(t2)) out.push({ type: '2d', give: X, take: Y });
                    }
                });
            });
            var rank = { '57': 0, '57-3': 1, '2d': 2 };
            out.sort(function (a, b) { return rank[a.type] - rank[b.type]; });
            return out;
        }
        // Whole year (index 0 = Apr 1), "keep it even" on, like Your Edit's default
        function buildSwap(myS, theirS, opt, meFirst) {
            var total = myS.length, nm = myS.slice(), nt = theirS.slice();
            var applied = [], skipped = [], cycles = Math.ceil(total / 12), turn = 0;
            function onDates(arr, anchor, s) { return arr.map(function (p) { return s + anchor + ((p - anchor + 12) % 12); }); }
            var runStart = opt.type === '2d' ? runs(opt.give.concat(opt.take))[0][0] : 0;
            for (var k = 0; k < cycles; k++) {
                var s = k * 12, takeIdx = [], giveIdx = [];
                if (opt.type === '57' || opt.type === '57-3') {
                    takeIdx = onDates(opt.take, opt.take[0], s);
                    giveIdx = onDates(opt.give, opt.give[0], s);
                } else if ((turn % 2 === 0) === meFirst) takeIdx = onDates(opt.take, runStart, s);
                else giveIdx = onDates(opt.give, runStart, s);
                var idxs = takeIdx.concat(giveIdx);
                if (idxs.some(function (x) { return x < 0 || x >= total; })) continue;
                if (opt.type === '2d') turn++;
                var bad = false;
                takeIdx.forEach(function (x) { if (nm[x] !== null || nt[x] === null) bad = true; });
                giveIdx.forEach(function (x) { if (nm[x] === null || nt[x] !== null) bad = true; });
                if (!bad) {
                    var keepM = nm.slice(), keepT = nt.slice();
                    takeIdx.forEach(function (x) { nm[x] = nt[x]; nt[x] = null; });
                    giveIdx.forEach(function (x) { nt[x] = nm[x]; nm[x] = null; });
                    idxs.forEach(function (x) {
                        [x - 1, x].forEach(function (a) {
                            if (bad || a < 0 || a + 1 >= total) return;
                            if (!restOK(nm[a], nm[a + 1]) || !restOK(nt[a], nt[a + 1])) bad = true;
                        });
                    });
                    if (bad) { nm = keepM; nt = keepT; }
                }
                if (bad) skipped.push(k + 1); else applied.push({ take: takeIdx, give: giveIdx });
            }
            var taken = 0, given = 0;
            applied.forEach(function (a) { taken += a.take.length; given += a.give.length; });
            if (opt.type === '2d' && taken !== given) {
                for (var j = applied.length - 1; j >= 0; j--) {
                    var a = applied[j];
                    if ((taken > given && a.take.length) || (given > taken && a.give.length)) {
                        a.take.forEach(function (x) { nt[x] = nm[x]; nm[x] = null; });
                        a.give.forEach(function (x) { nm[x] = nt[x]; nt[x] = null; });
                        applied.splice(j, 1);
                        taken -= a.take.length; given -= a.give.length;
                        break;
                    }
                }
            }
            return { my: nm, their: nt, applied: applied.length, skipped: skipped.length, taken: taken, given: given };
        }

        // A saved Your Edit plan -> { lineKey: { 'Y-M-D': code } } for your line and every partner line in it
        function planOverrides(plan) {
            var o = {};
            if (!plan || !plan.line) return o;
            o[plan.line] = {};
            Object.keys(plan.days || {}).forEach(function (d) { o[plan.line][d] = plan.days[d]; });
            (plan.partners || []).forEach(function (p) {
                if (!p || !p.lineKey) return;
                var m = o[p.lineKey] || (o[p.lineKey] = {});
                Object.keys(p.edits || {}).forEach(function (d) { m[d] = p.edits[d]; });
                Object.keys(p.swaps || {}).forEach(function (d) {
                    var r = p.swaps[d];
                    if (r) m[d] = r.dir === 'receive' ? 'SW-OFF' : 'SW-' + (r.shift || '');
                });
            });
            (plan.crossSwaps || []).forEach(function (x) {
                if (!x || !x.from || !x.to || !x.date) return;
                (o[x.from] || (o[x.from] = {}))[x.date] = 'SW-OFF';
                (o[x.to] || (o[x.to] = {}))[x.date] = 'SW-' + (x.shift || '');
            });
            return o;
        }

        function esc(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
        function baseCss() {
            return 'body{font-family:Arial,sans-serif;background:#0f172a;color:#e5e7eb;margin:0;padding:16px 20px;}' +
                'h1{margin:0 0 4px;color:#e94560;font-size:22px;}a{color:#93c5fd;}' +
                '.sub{color:#9ca3af;font-size:13px;margin-bottom:6px;max-width:1100px;}' +
                '.warn{background:#3b2f0b;border:1px solid #a16207;color:#fde68a;border-radius:6px;padding:7px 11px;font-size:12px;margin:8px 0 12px;max-width:1100px;}' +
                '.wibanner{position:sticky;top:0;z-index:30;background:#7c3aed;color:#fff;font-weight:bold;border-radius:8px;padding:9px 14px;margin:8px 0 10px;max-width:1100px;box-shadow:0 4px 12px rgba(0,0,0,.4);}' +
                '.bar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:8px 0 12px;}' +
                '.seg{display:inline-flex;border:1px solid #334155;border-radius:6px;overflow:hidden;}' +
                '.seg button{background:#16213e;color:#9ca3af;border:none;padding:6px 12px;font-size:12px;font-weight:bold;cursor:pointer;}' +
                '.seg button+button{border-left:1px solid #334155;}.seg button.on{background:#7c3aed;color:#fff;}' +
                '.st{font-size:11px;padding:2px 8px;border-radius:10px;font-weight:bold;white-space:nowrap;}' +
                '.st.avail{background:#14532d;color:#86efac;}.st.taken{background:#334155;color:#f3f4f6;}' +
                '.pbtn{padding:6px 12px;border:none;border-radius:6px;background:#475569;color:#fff;font-weight:bold;cursor:pointer;}' +
                '@media print{body{background:#fff;color:#000}.bar,.pbtn{display:none}}';
        }
        // Big "Back" button for pages that open in a new tab: closes this tab, which puts you back where you were
        var BACK_TO = { main: 'Back to the bid page', grid: 'Back to Who Works With Whom', line: 'Back to the previous page', youredit: 'Back to Your Edit' };
        function backButton(from) {
            return '<button id="backTop" class="backtop" title="Close this tab and go back">&#9664; ' + (BACK_TO[from] || 'Back') + '</button>';
        }
        function backCss() {
            return '.backtop{display:inline-block;background:#facc15;color:#111827;border:none;border-radius:8px;padding:9px 18px;font-size:15px;font-weight:bold;cursor:pointer;margin:0 0 10px;box-shadow:0 2px 8px rgba(0,0,0,.4);}.backtop:hover{background:#fde047;}@media print{.backtop{display:none}}';
        }
        function seg(id) {
            return '<span class="seg" id="' + id + '"><button data-v="ALL" class="on">Both</button><button data-v="SSOM">SSOM</button><button data-v="SOM">SOM</button></span>';
        }

        // ---- the "Who I Work With" page for one line (as bid, or a what-if with before -> after) ----
        function linePageDoc(data) {
            var me = data.me, wi = !!data.wi;
            var title = (wi ? 'WHAT-IF ' : '') + 'Who I Work With - Line ' + me.num + ' ' + me.desc;
            var css = baseCss() +
                'table.t{border-collapse:collapse;width:100%;max-width:1100px;font-size:13px;}' +
                '.t th{background:#1e293b;color:#cbd5e1;text-align:left;padding:7px 8px;font-size:12px;position:sticky;top:' + (wi ? '44px' : '0') + ';}' +
                '.t td{padding:6px 8px;border-bottom:1px solid #1e293b;}.t tr.r{cursor:pointer;}.t tr.r:hover td{background:#16213e;}' +
                '.meter{display:inline-block;width:90px;height:8px;background:#1e293b;border-radius:4px;vertical-align:middle;margin-left:6px;overflow:hidden;}.meter i{display:block;height:100%;background:#22c55e;}' +
                '.zero{color:#f87171;font-weight:bold;}.was{color:#9ca3af;}.up{color:#4ade80;font-weight:bold;}.dn2{color:#f87171;font-weight:bold;}' +
                '.never{max-width:1100px;background:#1e293b;border:1px solid #334155;border-radius:8px;padding:10px 12px;margin:16px 0;}' +
                '.never h3{margin:0 0 6px;font-size:15px;color:#fca5a5;}.chip{display:inline-block;background:#0f172a;border:1px solid #334155;border-radius:12px;padding:3px 10px;margin:3px;font-size:12px;}' +
                '.cal{margin:6px 0 10px;}.cal table{border-collapse:collapse;}.cal td{width:20px;height:16px;border:1px solid #0f172a;font-size:9px;text-align:center;color:#0f172a;}' +
                '.cal th{font-size:10px;color:#9ca3af;padding-right:6px;text-align:right;font-weight:normal;}' +
                '.dH{background:#16a34a;}.dD{background:#facc15;}.dm{background:#94a3b8;}.dt{background:#2563eb;}.dn{background:#111827;}.dx{background:transparent;border:none!important;}.hol{outline:2px solid #ef4444;outline-offset:-2px;}' +
                '.key span{display:inline-block;width:12px;height:12px;vertical-align:middle;margin:0 4px 0 10px;border-radius:2px;}.key{font-size:12px;color:#9ca3af;}' +
                '.search{display:flex;align-items:center;gap:10px;max-width:1100px;background:#fff;border:3px solid #7c3aed;border-radius:10px;padding:6px 14px;margin:12px 0 6px;box-shadow:0 0 0 4px rgba(124,58,237,.25);}' +
                '.search .sicon{font-size:22px;}.search input{flex:1;border:none;outline:none;font-size:20px;padding:8px 4px;color:#111827;background:transparent;}' +
                '#qcount{font-size:13px;color:#4b5563;white-space:nowrap;}mark{background:#fde047;color:#000;border-radius:2px;padding:0 1px;}' +
                '.qclear{background:#7c3aed;color:#fff;border:none;border-radius:6px;padding:7px 14px;font-size:14px;font-weight:bold;cursor:pointer;}' +
                '.t tr.r.isopen td{background:#1e3a5f;}.t tr.r.isopen td:first-child{box-shadow:inset 4px 0 0 #facc15;}' +
                '.calbar{display:flex;gap:10px;align-items:center;margin:4px 0 6px;font-size:13px;}' +
                '.back{background:#facc15;color:#111827;border:none;border-radius:6px;padding:7px 14px;font-size:13px;font-weight:bold;cursor:pointer;}' +
                '.hint{font-size:12px;color:#9ca3af;}' +
                '@media print{.search,.back{display:none}}';
            var sorts = '<button data-v="most" class="on">Most together</button><button data-v="least">Least together</button>' +
                (wi ? '<button data-v="chg">Biggest change</button>' : '') + '<button data-v="line">Line number</button>';
            return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + esc(title) + '</title><style>' + css + backCss() + '</style></head><body>' +
                backButton(data.from) +
                (wi ? '<div class="wibanner">&#129514; WHAT-IF: not real, only on your screen. ' + esc(data.wiNote || '') + '</div>' : '') +
                '<h1>&#128101; ' + (wi ? 'Who Would I Work With' : 'Who I Work With') + ': Line ' + esc(me.num) + ' (' + esc(me.desc) + ')</h1>' +
                '<div class="sub" id="hdr"></div>' +
                (wi ? '<div class="warn">Numbers show <b>as bid &rarr; with the what-if</b>. Everyone else is shown as bid. Nothing here is saved or shared.</div>'
                    : '<div class="warn">&#9888;&#65039; This is based on the lines <b>as bid</b>. It can\'t know about swaps, vacation, trades or anything else people do later, so real life will be different.</div>') +
                '<div class="search"><span class="sicon">&#128269;</span><input id="q" type="search" autocomplete="off" placeholder="Search for a name or line number..." aria-label="Search for a name or line number"><span id="qcount"></span><button id="qclear" class="qclear" style="display:none">&#10005; Clear</button></div>' +
                '<div class="bar">Show: ' + seg('typ') + ' &nbsp; Sort: <span class="seg" id="srt">' + sorts + '</span>' +
                (data.noLinks ? '' : ' <button class="pbtn" id="gridBtn">&#128101; Who Works With Whom grid</button>') +
                ' <button class="pbtn" onclick="window.print()">&#128424; Print</button></div>' +
                '<div class="key">Click a line to see the days you work together' + (wi ? ' (with the what-if)' : '') + '.<span class="dH"></span>on duty at the same time<span class="dD"></span>both working, different hours<span class="dm"></span>only you<span class="dt"></span>only them<span class="dn"></span>both off</div><br>' +
                '<table class="t"><thead><tr><th>Line</th><th>Bid by</th><th title="Days you are both working, any hours">Days together</th><th title="Your shifts that overlap theirs by at least 1 hour">Same hours</th><th title="Total hours you are both on duty at the same time">Hours together</th><th>Holidays together</th></tr></thead><tbody id="tb"></tbody></table>' +
                '<div class="never" id="never"></div>' +
                '<script>var D=' + JSON.stringify(data).replace(/</g, '\\u003c') + ';(' + linePageScript.toString() + ')();<\/script></body></html>';
        }

        // Runs inside that page
        function linePageScript() {
            var typ = 'ALL', srt = 'most', open = {}, q = '';
            var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
            function esc(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
            function hi(text) {
                text = String(text == null ? '' : text);
                if (!q) return esc(text);
                var i = text.toLowerCase().indexOf(q);
                return i === -1 ? esc(text) : esc(text.slice(0, i)) + '<mark>' + esc(text.slice(i, i + q.length)) + '</mark>' + esc(text.slice(i + q.length));
            }
            function matches(r) {
                if (!q) return true;
                var hay = (r.by || 'available') + ' | line ' + r.num + ' ' + r.desc + ' | ' + r.num + '-' + r.desc;
                return hay.toLowerCase().indexOf(q) !== -1;
            }
            function who(r) { return r.by ? '<span class="st taken">' + hi(r.by) + '</span>' : '<span class="st avail">' + hi('Available') + '</span>'; }
            function num(r, f) {
                if (!r.b || r.b[f] === r[f]) return String(r[f]);
                var d = r[f] - r.b[f];
                return '<span class="was">' + r.b[f] + ' &rarr;</span> <b>' + r[f] + '</b> <span class="' + (d > 0 ? 'up' : 'dn2') + '">' + (d > 0 ? '&#9650;' + d : '&#9660;' + (-d)) + '</span>';
            }
            function chg(r) { return r.b ? Math.abs(r.hours - r.b.hours) + Math.abs(r.same - r.b.same) : 0; }
            document.getElementById('hdr').innerHTML = D.year + '-' + (D.year + 1) + ' bid. Line ' + esc(D.me.num) + (D.me.by ? ' (bid by ' + esc(D.me.by) + ')' : '') +
                ' works <b>' + D.me.work + ' days</b>' + (D.me.bwork !== undefined && D.me.bwork !== D.me.work ? ' (' + D.me.bwork + ' as bid)' : '') +
                '. Here is every other SSOM and SOM line and how much of the year you are working together.';
            var holSet = {}; D.hol.forEach(function (h) { holSet[h[0]] = h[1]; });
            function cal(r) {
                var byMonth = [], idx = {};
                D.dates.forEach(function (ds, i) {
                    var p = ds.split('-'), mk = p[0] + '-' + p[1];
                    if (idx[mk] === undefined) { idx[mk] = byMonth.length; byMonth.push({ m: +p[1] - 1, cells: [] }); }
                    byMonth[idx[mk]].cells[+p[2]] = i;
                });
                var h = '<div class="cal"><div class="calbar"><button class="back" data-back="1">&#9664; Back to everyone</button><b>Days you work with Line ' + esc(r.num) + ' ' + r.desc + (r.by ? ' (' + esc(r.by) + ')' : '') + '</b></div><table>';
                byMonth.forEach(function (mo) {
                    h += '<tr><th>' + MON[mo.m] + '</th>';
                    for (var d = 1; d <= 31; d++) {
                        var i = mo.cells[d];
                        if (i === undefined) { h += '<td class="dx"></td>'; continue; }
                        var c = r.st.charAt(i), cls = c === 'H' ? 'dH' : c === 'D' ? 'dD' : c === 'm' ? 'dm' : c === 't' ? 'dt' : 'dn';
                        h += '<td class="' + cls + (holSet[i] ? ' hol' : '') + '" title="' + MON[mo.m] + ' ' + d + (holSet[i] ? ' (' + esc(holSet[i]) + ')' : '') + '">' + d + '</td>';
                    }
                    h += '</tr>';
                });
                return h + '</table>' + (D.noLinks ? '' : '<a href="#" data-open="' + r.k + '">Open Line ' + esc(r.num) + '\'s own Who I Work With page (new tab)</a>') + '</div>';
            }
            function render() {
                var rows = D.rows.filter(function (r) { return (typ === 'ALL' || r.desc === typ) && matches(r); });
                document.getElementById('qcount').textContent = q ? rows.length + (rows.length === 1 ? ' match' : ' matches') : '';
                rows.sort(function (a, b) {
                    if (srt === 'line') return (a.desc === b.desc ? 0 : a.desc === 'SSOM' ? -1 : 1) || (parseInt(a.num, 10) - parseInt(b.num, 10));
                    if (srt === 'chg') return (chg(b) - chg(a)) || (b.hours - a.hours);
                    var d = (b.hours - a.hours) || (b.days - a.days);
                    return srt === 'least' ? -d : d;
                });
                var maxH = 1; D.rows.forEach(function (r) { if (r.hours > maxH) maxH = r.hours; });
                var h = '';
                rows.forEach(function (r) {
                    var pct = D.me.work ? Math.round(r.days / D.me.work * 100) : 0;
                    h += '<tr class="r' + (open[r.k] ? ' isopen' : '') + '" data-k="' + r.k + '" title="' + (open[r.k] ? 'Click to close' : 'Click to see the days you work together') + '"><td><b>Line ' + hi(r.num) + '</b> <span style="color:#9ca3af;font-size:11px;">' + r.desc + '</span></td><td>' + who(r) + '</td>' +
                        '<td>' + num(r, 'days') + ' <span style="color:#9ca3af;">(' + pct + '%)</span></td>' +
                        '<td' + (r.same ? '' : ' class="zero"') + '>' + (r.same || (r.b && r.b.same) ? num(r, 'same') : 'never') + (r.same === 0 && r.b && r.b.same ? ' <span class="zero">never</span>' : '') + '</td>' +
                        '<td>' + num(r, 'hours') + '<span class="meter"><i style="width:' + Math.round(r.hours / maxH * 100) + '%"></i></span></td>' +
                        '<td>' + num(r, 'hol') + '</td></tr>';
                    if (open[r.k]) h += '<tr><td colspan="6">' + cal(r) + '</td></tr>';
                });
                document.getElementById('tb').innerHTML = h || '<tr><td colspan="6" style="color:#9ca3af;padding:14px;">' + (q ? 'Nobody matches &quot;' + esc(q) + '&quot;' + (typ !== 'ALL' ? ' in ' + typ + ' lines. Try Both.' : '. Check the spelling, or try just part of the name.') : 'No lines.') + '</td></tr>';
                var pool = D.rows.filter(function (r) { return typ === 'ALL' || r.desc === typ; });
                var never = pool.filter(function (r) { return r.same === 0; });
                var rare = pool.filter(function (r) { return r.same > 0 && r.same <= Math.max(1, Math.round(D.me.work * 0.1)); });
                function chips(a) { return a.length ? a.map(function (r) { return '<span class="chip">Line ' + esc(r.num) + ' ' + r.desc + ' &middot; ' + (r.by ? esc(r.by) : 'Available') + '</span>'; }).join('') : '<span style="color:#9ca3af;font-size:12px;">None</span>'; }
                document.getElementById('never').innerHTML = '<h3>&#128683; Who you don\'t work with' + (D.wi ? ' (with the what-if)' : '') + '</h3>' +
                    '<div style="font-size:12px;color:#9ca3af;margin-bottom:4px;"><b style="color:#e5e7eb;">Never at the same time</b> (your shifts never overlap theirs all year):</div>' + chips(never) +
                    '<div style="font-size:12px;color:#9ca3af;margin:8px 0 4px;"><b style="color:#e5e7eb;">Rarely</b> (10% of your shifts or fewer):</div>' + chips(rare);
            }
            function segw(id, fn) {
                var s = document.getElementById(id);
                s.addEventListener('click', function (e) {
                    var b = e.target.closest('button'); if (!b) return;
                    [].forEach.call(s.querySelectorAll('button'), function (x) { x.classList.toggle('on', x === b); });
                    fn(b.getAttribute('data-v')); render();
                });
            }
            segw('typ', function (v) { typ = v; });
            segw('srt', function (v) { srt = v; });
            var qi = document.getElementById('q'), qc = document.getElementById('qclear');
            function backToEveryone() {
                open = {};
                q = ''; qi.value = ''; qc.style.display = 'none';
                render();
                window.scrollTo(0, 0);
                qi.focus();
            }
            qi.addEventListener('input', function () {
                q = qi.value.trim().toLowerCase();
                qc.style.display = q ? '' : 'none';
                open = {};
                render();
                var vis = document.querySelectorAll('#tb tr.r');
                if (q && vis.length === 1) { open[vis[0].getAttribute('data-k')] = true; render(); }
            });
            qi.addEventListener('keydown', function (e) { if (e.key === 'Escape') backToEveryone(); });
            qc.addEventListener('click', backToEveryone);
            qi.focus();
            function openPage(builder, arg, from) {
                var op = window.opener;
                if (!op || op.closed || typeof op[builder] !== 'function') { alert('Go back to the main Polish Bid page and open this again. (The main page was closed or moved.)'); return; }
                var html = builder === 'buildWhoWorksWithWhomHTML' ? op[builder](arg) : op[builder](arg, 'line'); if (!html) return;
                var w = window.open('', '_blank');
                if (!w) { alert('Your browser blocked the new tab. Allow pop-ups for this site and try again.'); return; }
                try { w.opener = op; } catch (x) {}
                w.document.open(); w.document.write(html); w.document.close();
            }
            document.getElementById('tb').addEventListener('click', function (e) {
                var a = e.target.closest('[data-open]');
                if (a) { e.preventDefault(); openPage('buildWhoIWorkWithHTML', a.getAttribute('data-open')); return; }
                if (e.target.closest('[data-back]')) { backToEveryone(); return; }
                var tr = e.target.closest('tr.r'); if (!tr) return;
                var k = tr.getAttribute('data-k'), was = !!open[k];
                open = {};                       // one at a time: opening a line closes the last one
                if (!was) open[k] = true;
                render();
                var row = document.querySelector('#tb tr.r[data-k="' + k + '"]');
                if (row && !was) row.scrollIntoView({ block: 'nearest' });
            });
            var gb = document.getElementById('gridBtn');
            if (gb) gb.onclick = function () { openPage('buildWhoWorksWithWhomHTML', 'line'); };
            document.getElementById('backTop').onclick = function () {
                window.close();
                setTimeout(function () { if (!window.closed) alert('To go back, close this tab (click the X on this tab at the top of your browser).'); }, 300);
            };
            render();
        }

        // Build line-page data for line index `mi` from start arrays (base = as bid, cur = what-if; cur may equal base)
        function lineData(lines, base, cur, mi, dates, holIdx, holNames, year, wi, wiNote, noLinks) {
            var holSet = {}; holIdx.forEach(function (i) { holSet[i] = true; });
            var me = lines[mi], work = 0, bwork = 0;
            cur[mi].forEach(function (x) { if (x !== null) work++; });
            base[mi].forEach(function (x) { if (x !== null) bwork++; });
            var rows = [];
            lines.forEach(function (o, j) {
                if (j === mi) return;
                var p = pairCore(cur[mi], cur[j], holSet, true);
                var r = { k: o.k, num: o.num, desc: o.desc, by: o.by || '', days: p.days, same: p.same, hours: p.hours, hol: p.hol, st: p.st };
                if (wi) { var b = pairCore(base[mi], base[j], holSet, false); r.b = { days: b.days, same: b.same, hours: b.hours, hol: b.hol }; }
                rows.push(r);
            });
            return {
                me: { k: me.k, num: me.num, desc: me.desc, work: work, bwork: wi ? bwork : undefined, by: me.by || '' },
                rows: rows, dates: dates, hol: holIdx.map(function (i) { return [i, holNames[dates[i]]]; }), year: year,
                wi: !!wi, wiNote: wiNote || '', noLinks: !!noLinks
            };
        }

        return { OFF: OFF, isOff: isOff, startOf: startOf, pairCore: pairCore, swapOptions: swapOptions, buildSwap: buildSwap,
            planOverrides: planOverrides, linePageDoc: linePageDoc, lineData: lineData, esc: esc, baseCss: baseCss, seg: seg, runs: runs,
            backButton: backButton, backCss: backCss };
    }
    const CREW = crewLib();

    // =====================================================================
    // WHO I WORK WITH / WHO WORKS WITH WHOM (main page side)
    // Based on the lines AS BID for the full year (May changes and seasonal
    // desks included). What-ifs happen only in the opened tab.
    // =====================================================================
    let crewCache = null;
    window.addEventListener('patternsLoaded', function () { crewCache = null; });

    function crewData() {
        if (crewCache) return crewCache;
        const bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;
        const dates = [];
        for (let d = new Date(bidYear, 3, 1); d <= new Date(bidYear + 1, 2, 31); d.setDate(d.getDate() + 1)) {
            dates.push(d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate());
        }
        const H = window.HOLIDAYS || {};
        const holIdx = [];
        dates.forEach(function (ds, i) { if (H[ds]) holIdx.push(i); });
        const order = ANNUAL_BID.slice().sort(function (a, b) {
            if (a.lineDesc !== b.lineDesc) return a.lineDesc === 'SSOM' ? -1 : 1;
            return (parseInt(a.lineNumber || getDisplayNumber(a.lineNbr), 10) || 0) - (parseInt(b.lineNumber || getDisplayNumber(b.lineNbr), 10) || 0);
        });
        const lines = [];
        order.forEach(function (l) {
            const cal = ALL_LINES_CALENDAR[l.lineNbr];
            if (!cal) return;
            const start = dates.map(function (ds) { const day = cal.days[ds]; return CREW.startOf(day ? day.s : null); });
            const pat = [];
            for (let i = 0; i < 12; i++) pat.push(CREW.startOf(l.days[i]));
            const work = start.filter(function (x) { return x !== null; }).length;
            lines.push({ key: l.lineNbr, num: String(l.lineNumber || getDisplayNumber(l.lineNbr)), desc: l.lineDesc, start: start, pat: pat, work: work });
        });
        crewCache = { bidYear: bidYear, dates: dates, holIdx: holIdx, holNames: H, lines: lines };
        return crewCache;
    }

    function crewPair(A, B, holIdx, wantDays) {
        const holSet = {};
        holIdx.forEach(function (i) { holSet[i] = true; });
        return CREW.pairCore(A.start, B.start, holSet, wantDays);
    }

    function crewEsc(t) { return CREW.esc(t); }

    // ---------- one line (as bid) ----------
    function buildWhoIWorkWithHTML(lineKey, from) {
        const C = crewData();
        const mi = C.lines.findIndex(function (l) { return l.key === lineKey; });
        if (mi < 0) return null;
        const bidders = getLineToBidder();
        const L = C.lines.map(function (l) { return { k: l.key, num: l.num, desc: l.desc, by: bidders[l.key] || '' }; });
        const S = C.lines.map(function (l) { return l.start; });
        const data = CREW.lineData(L, S, S, mi, C.dates, C.holIdx, C.holNames, C.bidYear, false, '', false);
        data.from = from || 'main';
        return CREW.linePageDoc(data);
    }

    // ---------- everyone vs everyone (+ private what-if panel) ----------
    function buildWhoWorksWithWhomHTML(from) {
        const C = crewData();
        const bidders = getLineToBidder();
        const L = C.lines, n = L.length;
        const hours = [], days = [], same = [];
        for (let i = 0; i < n; i++) { hours.push(new Array(n).fill(0)); days.push(new Array(n).fill(0)); same.push(new Array(n).fill(0)); }
        for (let i = 0; i < n; i++) {
            for (let j = i + 1; j < n; j++) {
                const p = crewPair(L[i], L[j], C.holIdx, false), q = crewPair(L[j], L[i], C.holIdx, false);
                hours[i][j] = hours[j][i] = p.hours;
                days[i][j] = days[j][i] = p.days;
                same[i][j] = p.same; same[j][i] = q.same;
            }
        }
        const holNames = {};
        C.holIdx.forEach(function (i) { holNames[C.dates[i]] = C.holNames[C.dates[i]]; });
        const data = {
            year: C.bidYear, dates: C.dates, holIdx: C.holIdx, holNames: holNames,
            lines: L.map(function (l) { return { k: l.key, num: l.num, desc: l.desc, work: l.work, by: bidders[l.key] || '', start: l.start, pat: l.pat }; }),
            hours: hours, days: days, same: same
        };
        const css = CREW.baseCss() +
            '.wrap{overflow:auto;max-height:calc(100vh - 190px);border:1px solid #334155;border-radius:6px;}' +
            'table.g{border-collapse:separate;border-spacing:0;font-size:10px;}' +
            '.g th,.g td{border-right:1px solid #0f172a;border-bottom:1px solid #0f172a;}' +
            '.g td{width:28px;min-width:28px;height:20px;text-align:center;color:#0f172a;font-weight:bold;cursor:default;}' +
            '.g thead th{position:sticky;top:0;background:#1e293b;color:#cbd5e1;z-index:2;height:150px;vertical-align:bottom;padding:4px 0;}' +
            '.g thead th .nm{color:#e5e7eb;}.g thead th .nm.av{color:#86efac;}' +
            '.g thead th div{writing-mode:vertical-rl;transform:rotate(180deg);white-space:nowrap;margin:0 auto;max-height:142px;overflow:hidden;text-overflow:ellipsis;font-weight:normal;}' +
            '.g tbody th{position:sticky;left:0;background:#1e293b;color:#e5e7eb;text-align:left;white-space:nowrap;padding:0 8px;z-index:1;font-weight:normal;cursor:pointer;}' +
            '.g tbody th:hover{color:#93c5fd;text-decoration:underline;}' +
            '.g thead th.corner{left:0;z-index:3;}' +
            '.g td.self{background:#334155!important;}.g td.z{color:#f87171;}' +
            '.g td.chg{outline:2px solid #facc15;outline-offset:-2px;}.g th.chgL{color:#facc15!important;}' +
            '.g .grpS{border-left:3px solid #e94560;}.g tr.grpT td,.g tr.grpT th{border-top:3px solid #e94560;}' +
            '.g tr:hover td,.g tr:hover th{filter:brightness(1.15);}' +
            '#tip{position:fixed;pointer-events:none;background:#111827;border:1px solid #475569;border-radius:6px;padding:7px 10px;font-size:12px;display:none;z-index:40;max-width:340px;}' +
            '.scale{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#9ca3af;}.scale i{display:inline-block;width:18px;height:12px;}' +
            '.wipanel{background:#1e1b4b;border:2px solid #7c3aed;border-radius:10px;padding:10px 14px;margin:6px 0 10px;max-width:1300px;}' +
            '.wipanel h3{margin:0 0 6px;font-size:15px;color:#c4b5fd;}.wipanel select{background:#0f172a;color:#e5e7eb;border:1px solid #475569;border-radius:5px;padding:5px;font-size:12px;max-width:240px;}' +
            '.wirow{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0;font-size:12px;}' +
            '.wbtn{padding:6px 11px;border:none;border-radius:6px;background:#7c3aed;color:#fff;font-weight:bold;cursor:pointer;font-size:12px;}.wbtn.gray{background:#475569;}.wbtn:disabled{opacity:.4;cursor:default;}' +
            '.witem{display:flex;gap:8px;align-items:center;background:#0f172a;border:1px solid #334155;border-radius:6px;padding:5px 9px;margin:4px 0;font-size:12px;}' +
            '.witem button{background:none;border:none;color:#f87171;font-size:15px;cursor:pointer;margin-left:auto;}' +
            '.wimsg{font-size:12px;color:#fde68a;margin-top:4px;}';
        return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Who Works With Whom - ' + C.bidYear + '-' + (C.bidYear + 1) + '</title><style>' + css + CREW.backCss() + '</style></head><body>' +
            CREW.backButton(from === 'line' ? 'line' : 'main') +
            '<div class="wibanner" id="wiBanner" style="display:none"></div>' +
            '<h1>&#128101; Who Works With Whom</h1>' +
            '<div class="sub">' + C.bidYear + '-' + (C.bidYear + 1) + ' bid. Every SSOM and SOM line against every other line. Darker green = more time together; red 0 = never at the same time. Hover a square for details. Click a line name for its own Who I Work With page.</div>' +
            '<div class="warn" id="asBidWarn">&#9888;&#65039; Based on the lines <b>as bid</b>. Swaps, vacation, trades and anything else people do later aren\'t known here. Try the <b>&#129514; What-if</b> button to see what swaps would change.</div>' +
            '<div class="bar">Show: ' + CREW.seg('typ') +
            ' &nbsp; Measure: <span class="seg" id="met"><button data-v="same" class="on" title="How many of the row line\'s shifts overlap the column line\'s by at least 1 hour">Shifts together</button><button data-v="days">Days together</button><button data-v="hours">Hours together</button></span>' +
            ' <span class="scale" id="scale"></span> <button class="wbtn" id="wiToggle">&#129514; What-if</button> <button class="pbtn" onclick="window.print()">&#128424; Print</button></div>' +
            '<div class="wipanel" id="wiPanel" style="display:none">' +
            '<h3>&#129514; What-if (private: only on your screen, nothing is saved or shared)</h3>' +
            '<div class="wirow"><b id="wiAddLbl">Add a swap:</b> <select id="wiA"></select> &harr; <select id="wiB"></select> <select id="wiT"></select> <select id="wiF"></select> <button class="wbtn" id="wiAdd">+ Add swap</button> <span id="wiAdded" style="color:#86efac;font-weight:bold;"></span></div>' +
            '<div class="wirow"><button class="wbtn gray" id="wiOpen">&#128194; Open file</button><span style="color:#9ca3af">a Your Edit plan (one or more) or a saved what-if</span>' +
            ' <button class="wbtn gray" id="wiSave">&#128190; Save what-if</button> <button class="wbtn gray" id="wiClear">&#8634; Back to as bid</button>' +
            '<input type="file" id="wiFile" accept=".json,application/json" multiple style="display:none"></div>' +
            '<div id="wiList"></div><div class="wimsg" id="wiMsg"></div></div>' +
            '<div class="wrap"><table class="g" id="g"></table></div><div id="tip"></div>' +
            '<script>var D=' + JSON.stringify(data).replace(/</g, '\\u003c') + ';var CREW=(' + crewLib.toString() + ')();(' + crewGridPageScript.toString() + ')();<\/script></body></html>';
    }

    function crewGridPageScript() {
        var typ = 'ALL', met = 'same';
        var N = D.lines.length;
        var base = D.lines.map(function (l) { return l.start; });
        var bM = { hours: D.hours, days: D.days, same: D.same };
        var cur = base, M = bM, changedLines = {};
        var W = { swaps: [], plans: [] };       // the what-if (starts empty every time)
        var results = [];
        var idxOf = {}; D.lines.forEach(function (l, i) { idxOf[l.k] = i; });
        var dayIdx = {}; D.dates.forEach(function (d, i) { dayIdx[d] = i; });
        var holSet = {}; D.holIdx.forEach(function (i) { holSet[i] = true; });
        var TYPE = { '57': '5 On / 7 Off (trade 2-day blocks)', '57-3': '5 On / 7 Off (trade 3-day blocks)', '2d': '2-Day Pickup' };
        function esc(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
        function lbl(l) { return l.num + ' ' + l.desc; }
        function nm(l) { return 'Line ' + lbl(l) + (l.by ? ' (' + l.by + ')' : ''); }
        function active() { return W.swaps.length + W.plans.length > 0; }

        // ---- what-if math ----
        function recompute() {
            results = [];
            if (!active()) { cur = base; M = bM; changedLines = {}; return; }
            var eff = base.map(function (a) { return a.slice(); });
            W.plans.forEach(function (pl) {
                var o = CREW.planOverrides(pl.plan), lines = [], unknown = 0;
                Object.keys(o).forEach(function (k) {
                    var i = idxOf[k];
                    if (i === undefined) { unknown++; return; }
                    lines.push(k);
                    Object.keys(o[k]).forEach(function (d) { if (dayIdx[d] !== undefined) eff[i][dayIdx[d]] = CREW.startOf(o[k][d]); });
                });
                results.push({ kind: 'plan', lines: lines, unknown: unknown });
            });
            W.swaps.forEach(function (sw) {
                var a = idxOf[sw.a], b = idxOf[sw.b];
                if (a === undefined || b === undefined) { results.push({ kind: 'swap', applied: 0, skipped: 0, missing: true }); return; }
                var r = CREW.buildSwap(eff[a], eff[b], { type: sw.type, give: sw.give, take: sw.take }, sw.aFirst !== false);
                eff[a] = r.my; eff[b] = r.their;
                results.push({ kind: 'swap', applied: r.applied, skipped: r.skipped, taken: r.taken, given: r.given });
            });
            changedLines = {};
            for (var i = 0; i < N; i++) {
                for (var x = 0; x < eff[i].length; x++) if (eff[i][x] !== base[i][x]) { changedLines[i] = true; break; }
            }
            cur = eff;
            M = { hours: bM.hours.map(function (r) { return r.slice(); }), days: bM.days.map(function (r) { return r.slice(); }), same: bM.same.map(function (r) { return r.slice(); }) };
            Object.keys(changedLines).forEach(function (si) {
                var i = +si;
                for (var j = 0; j < N; j++) {
                    if (j === i) continue;
                    var p = CREW.pairCore(cur[i], cur[j], holSet, false), q = CREW.pairCore(cur[j], cur[i], holSet, false);
                    M.hours[i][j] = M.hours[j][i] = p.hours;
                    M.days[i][j] = M.days[j][i] = p.days;
                    M.same[i][j] = p.same; M.same[j][i] = q.same;
                }
            });
        }

        function color(v, max) {
            if (!v) return '#1f2937';
            var t = Math.min(1, v / max);
            var r = Math.round(220 - 200 * t), g = Math.round(252 - 90 * t), b = Math.round(231 - 180 * t);
            return 'rgb(' + r + ',' + g + ',' + b + ')';
        }
        function render() {
            var idx = []; D.lines.forEach(function (l, i) { if (typ === 'ALL' || l.desc === typ) idx.push(i); });
            var X = M[met], B = bM[met], max = 1;
            idx.forEach(function (i) { idx.forEach(function (j) { if (i !== j && X[i][j] > max) max = X[i][j]; }); });
            var h = '<thead><tr><th class="corner"></th>';
            idx.forEach(function (j, c) {
                var l = D.lines[j], first = c > 0 && D.lines[idx[c - 1]].desc !== l.desc;
                h += '<th class="' + (first ? 'grpS' : '') + (changedLines[j] ? ' chgL' : '') + '" title="Line ' + esc(lbl(l)) + (l.by ? ' - ' + esc(l.by) : ' - Available') + '"><div><b>' + esc(l.num) + ' ' + (l.desc === 'SSOM' ? 'SS' : 'S') + '</b> ' + (l.by ? '<span class="nm">' + esc(l.by) + '</span>' : '<span class="nm av">Available</span>') + '</div></th>';
            });
            h += '</tr></thead><tbody>';
            idx.forEach(function (i, r) {
                var l = D.lines[i], first = r > 0 && D.lines[idx[r - 1]].desc !== l.desc;
                h += '<tr' + (first ? ' class="grpT"' : '') + '><th data-k="' + l.k + '" class="' + (changedLines[i] ? 'chgL' : '') + '" title="Open Line ' + esc(lbl(l)) + '\'s Who I Work With page">' + (changedLines[i] ? '&#129514; ' : '') + 'Line ' + esc(lbl(l)) + ' &middot; ' + (l.by ? esc(l.by) : '<span style="color:#86efac">Available</span>') + '</th>';
                idx.forEach(function (j, c) {
                    var cf = c > 0 && D.lines[idx[c - 1]].desc !== D.lines[j].desc ? ' grpS' : '';
                    if (i === j) { h += '<td class="self' + cf + '"></td>'; return; }
                    var v = X[i][j], ch = v !== B[i][j];
                    h += '<td class="' + (v ? '' : 'z') + cf + (ch ? ' chg' : '') + '" data-i="' + i + '" data-j="' + j + '" style="background:' + color(v, max) + '">' + v + '</td>';
                });
                h += '</tr>';
            });
            document.getElementById('g').innerHTML = h + '</tbody>';
            document.getElementById('scale').innerHTML = (met === 'same' ? 'Number = the row line\'s shifts that overlap the column line\'s. ' : met === 'days' ? 'Number = days both lines work. ' : 'Number = hours on duty at the same time. ') +
                'less <i style="background:' + color(1, 4) + '"></i><i style="background:' + color(2, 4) + '"></i><i style="background:' + color(3, 4) + '"></i><i style="background:' + color(4, 4) + '"></i> more &nbsp; <i style="background:#1f2937"></i> never' +
                (active() ? ' &nbsp; <i style="outline:2px solid #facc15;outline-offset:-2px;background:transparent"></i> changed by the what-if' : '');
            var nCh = Object.keys(changedLines).length;
            var ban = document.getElementById('wiBanner');
            ban.style.display = active() ? 'block' : 'none';
            ban.innerHTML = '&#129514; WHAT-IF: not real, only on your screen. ' + nCh + ' line' + (nCh === 1 ? '' : 's') + ' changed; yellow-outlined squares are different from the bid.';
            document.getElementById('asBidWarn').style.display = active() ? 'none' : '';
        }
        function seg(id, fn) {
            var s = document.getElementById(id);
            s.addEventListener('click', function (e) {
                var b = e.target.closest('button'); if (!b) return;
                [].forEach.call(s.querySelectorAll('button'), function (x) { x.classList.toggle('on', x === b); });
                fn(b.getAttribute('data-v')); render();
            });
        }
        seg('typ', function (v) { typ = v; });
        seg('met', function (v) { met = v; });
        var tip = document.getElementById('tip');
        document.getElementById('g').addEventListener('mousemove', function (e) {
            var td = e.target.closest('td[data-i]');
            if (!td) { tip.style.display = 'none'; return; }
            var i = +td.getAttribute('data-i'), j = +td.getAttribute('data-j'), a = D.lines[i], b = D.lines[j];
            function v(m, x, y) { var now = M[m][x][y], was = bM[m][x][y]; return now === was ? '<b>' + (now || (m === 'same' ? 'never' : 0)) + '</b>' : was + ' &rarr; <b style="color:#facc15">' + now + '</b>'; }
            tip.innerHTML = (active() ? '<div style="color:#c4b5fd;font-weight:bold;">&#129514; What-if (as bid &rarr; what-if)</div>' : '') +
                '<b>Line ' + esc(lbl(a)) + '</b> (' + (a.by ? esc(a.by) : 'Available') + ')<br>&amp; <b>Line ' + esc(lbl(b)) + '</b> (' + (b.by ? esc(b.by) : 'Available') + ')<hr style="border-color:#334155">' +
                'Days together: ' + v('days', i, j) + '<br>' +
                'Hours at the same time: ' + v('hours', i, j) + '<br>' +
                'Line ' + esc(a.num) + ' shifts overlapping: ' + v('same', i, j) + '<br>' +
                'Line ' + esc(b.num) + ' shifts overlapping: ' + v('same', j, i);
            tip.style.display = 'block';
            tip.style.left = Math.min(e.clientX + 14, window.innerWidth - 350) + 'px';
            tip.style.top = Math.min(e.clientY + 14, window.innerHeight - 160) + 'px';
        });
        document.getElementById('g').addEventListener('mouseleave', function () { tip.style.display = 'none'; });
        function newTab(html) {
            var w = window.open('', '_blank');
            if (!w) { alert('Your browser blocked the new tab. Allow pop-ups for this site and try again.'); return; }
            try { w.opener = window.opener; } catch (x) {}
            w.document.open(); w.document.write(html); w.document.close();
        }
        document.getElementById('g').addEventListener('click', function (e) {
            var th = e.target.closest('tbody th[data-k]'); if (!th) return;
            var k = th.getAttribute('data-k');
            if (active()) {
                // this line's page with the what-if, built right here
                var L = D.lines.map(function (l) { return { k: l.k, num: l.num, desc: l.desc, by: l.by }; });
                var ld = CREW.lineData(L, base, cur, idxOf[k], D.dates, D.holIdx, D.holNames, D.year, true, describe(), true);
                ld.from = 'grid';
                newTab(CREW.linePageDoc(ld));
                return;
            }
            var op = window.opener;
            if (!op || op.closed || typeof op.buildWhoIWorkWithHTML !== 'function') { alert('Go back to the main Polish Bid page and open this again. (The main page was closed or moved.)'); return; }
            var html = op.buildWhoIWorkWithHTML(k, 'grid'); if (!html) return;
            newTab(html);
        });

        document.getElementById('backTop').onclick = function () {
            if (active() && !confirm('Leave this page? Your what-if will be lost unless you click Save what-if first.')) return;
            window.close();
            setTimeout(function () { if (!window.closed) alert('To go back, close this tab (click the X on this tab at the top of your browser).'); }, 300);
        };

        // ---- what-if panel ----
        var selA = document.getElementById('wiA'), selB = document.getElementById('wiB'), selT = document.getElementById('wiT'), selF = document.getElementById('wiF');
        var opts = [];
        document.getElementById('wiToggle').onclick = function () {
            var p = document.getElementById('wiPanel');
            p.style.display = p.style.display === 'none' ? 'block' : 'none';
        };
        selA.innerHTML = '<option value="">Pick a line...</option>' + D.lines.map(function (l) { return '<option value="' + l.k + '">' + esc(nm(l)) + '</option>'; }).join('');
        function fillB() {
            var a = idxOf[selA.value];
            selB.innerHTML = ''; selT.innerHTML = ''; selF.innerHTML = ''; selF.style.display = 'none';
            if (a === undefined) { selB.innerHTML = '<option value="">then a partner...</option>'; updAdd(); return; }
            var list = [];
            D.lines.forEach(function (l, j) {
                if (j === a || l.desc !== D.lines[a].desc) return;
                if (CREW.swapOptions(D.lines[a].pat, l.pat).length) list.push(j);
            });
            selB.innerHTML = list.length ? '<option value="">Partner (' + list.length + ' match' + (list.length === 1 ? '' : 'es') + ')...</option>' + list.map(function (j) { return '<option value="' + D.lines[j].k + '">' + esc(nm(D.lines[j])) + '</option>'; }).join('')
                : '<option value="">No 5/7 or 2-Day matches for this line</option>';
            updAdd();
        }
        function fillT() {
            var a = idxOf[selA.value], b = idxOf[selB.value];
            selT.innerHTML = ''; selF.innerHTML = ''; selF.style.display = 'none'; opts = [];
            if (a !== undefined && b !== undefined) {
                opts = CREW.swapOptions(D.lines[a].pat, D.lines[b].pat);
                selT.innerHTML = opts.map(function (o, n) { return '<option value="' + n + '">' + TYPE[o.type] + '</option>'; }).join('');
            }
            fillF(); updAdd();
        }
        function fillF() {
            var o = opts[+selT.value], a = idxOf[selA.value], b = idxOf[selB.value];
            if (!o || o.type !== '2d') { selF.style.display = 'none'; return; }
            selF.style.display = '';
            selF.innerHTML = '<option value="a">Line ' + esc(lbl(D.lines[a])) + ' works the 4 days first</option><option value="b">Line ' + esc(lbl(D.lines[b])) + ' works the 4 days first</option>';
        }
        function updAdd() { document.getElementById('wiAdd').disabled = !opts.length || !selB.value; }
        selA.onchange = fillB; selB.onchange = fillT; selT.onchange = function () { fillF(); updAdd(); };
        fillB();
        document.getElementById('wiAdd').onclick = function () {
            var o = opts[+selT.value]; if (!o) return;
            var sw = { a: selA.value, b: selB.value, type: o.type, give: o.give, take: o.take, aFirst: o.type !== '2d' || selF.value !== 'b' };
            var dup = W.swaps.some(function (x) {
                return x.type === sw.type && ((x.a === sw.a && x.b === sw.b) || (x.a === sw.b && x.b === sw.a));
            });
            if (dup) { alert('That swap is already in your what-if.'); return; }
            W.swaps.push(sw);
            var a = D.lines[idxOf[sw.a]], b = D.lines[idxOf[sw.b]];
            // reset the form so the next swap starts fresh
            selA.value = ''; fillB();
            document.getElementById('wiAdd').innerHTML = '+ Add another swap';
            document.getElementById('wiAddLbl').textContent = 'Add another swap:';
            var ad = document.getElementById('wiAdded');
            ad.textContent = '\u2713 Added Line ' + a.num + ' ' + a.desc + ' & Line ' + b.num + ' ' + b.desc + '. Add as many as you like.';
            clearTimeout(ad._t); ad._t = setTimeout(function () { ad.textContent = ''; }, 6000);
            update();
        };
        function describe() {
            var parts = [];
            W.swaps.forEach(function (s) { var a = D.lines[idxOf[s.a]], b = D.lines[idxOf[s.b]]; if (a && b) parts.push('L' + a.num + ' ' + a.desc + ' & L' + b.num + ' ' + b.desc + ' ' + (s.type === '2d' ? '2-Day Pickup' : '5/7')); });
            W.plans.forEach(function (p) { parts.push('plan ' + p.name); });
            return 'What-if: ' + parts.join('; ') + '.';
        }
        function renderList() {
            var h = '';
            W.swaps.forEach(function (s, n) {
                var a = D.lines[idxOf[s.a]], b = D.lines[idxOf[s.b]], r = results[W.plans.length + n] || {};
                h += '<div class="witem">&#128260; <b>' + (a ? esc(nm(a)) : esc(s.a)) + '</b> &harr; <b>' + (b ? esc(nm(b)) : esc(s.b)) + '</b> &middot; ' + TYPE[s.type] +
                    (s.type === '2d' && a && b ? ' &middot; ' + esc('Line ' + (s.aFirst ? a.num : b.num)) + ' first' : '') +
                    ' <span style="color:' + (r.applied === 0 && !r.missing ? '#fca5a5' : '#9ca3af') + '">&middot; ' + (r.missing ? 'line not found'
                        : r.applied === 0 ? 'could not be done: these lines were already changed by a swap or plan above (or the 8-hour rest rule)'
                        : r.applied + ' cycle' + (r.applied === 1 ? '' : 's') + ' swapped' + (r.skipped ? ', ' + r.skipped + ' skipped (already changed above, or 8-hour rest)' : '')) + '</span>' +
                    '<button title="Remove" data-rm="s' + n + '">&#10005;</button></div>';
            });
            W.plans.forEach(function (p, n) {
                var r = results[n] || {};
                h += '<div class="witem">&#128196; <b>' + esc(p.name) + '</b> &middot; changes ' + (r.lines || []).map(function (k) { var l = D.lines[idxOf[k]]; return l ? 'Line ' + esc(lbl(l)) : esc(k); }).join(', ') +
                    (r.unknown ? ' <span style="color:#fca5a5">(' + r.unknown + ' line(s) not in this bid)</span>' : '') +
                    '<button title="Remove" data-rm="p' + n + '">&#10005;</button></div>';
            });
            var n = W.swaps.length + W.plans.length;
            document.getElementById('wiList').innerHTML = h
                ? '<div style="font-size:12px;color:#c4b5fd;margin-top:6px;"><b>In this what-if (' + W.swaps.length + ' swap' + (W.swaps.length === 1 ? '' : 's') + (W.plans.length ? ', ' + W.plans.length + ' plan file' + (W.plans.length === 1 ? '' : 's') : '') + '):</b> they are applied top to bottom. Click &#10005; to take one out.</div>' + h
                : '<div style="color:#9ca3af;font-size:12px;">Nothing added yet. Add as many swaps as you like, or open a file. The grid shows the lines as bid until you do.</div>';
            document.getElementById('wiAdd').innerHTML = n ? '+ Add another swap' : '+ Add swap';
            document.getElementById('wiAddLbl').textContent = n ? 'Add another swap:' : 'Add a swap:';
        }
        document.getElementById('wiList').addEventListener('click', function (e) {
            var b = e.target.closest('[data-rm]'); if (!b) return;
            var v = b.getAttribute('data-rm');
            if (v.charAt(0) === 's') W.swaps.splice(+v.slice(1), 1); else W.plans.splice(+v.slice(1), 1);
            update();
        });
        function msg(t) { document.getElementById('wiMsg').innerHTML = t || ''; }
        function update() { recompute(); renderList(); render(); }
        document.getElementById('wiClear').onclick = function () { W = { swaps: [], plans: [] }; msg(''); update(); };
        document.getElementById('wiSave').onclick = function () {
            if (!active()) { alert('Add a swap or open a plan first.'); return; }
            var out = { app: 'PolishBid-WhatIf', version: 1, bidYear: D.year, savedAt: new Date().toISOString(), swaps: W.swaps, plans: W.plans };
            var a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' }));
            a.download = 'WhatIf_' + D.year + '-' + (D.year + 1) + '_' + new Date().toISOString().slice(0, 10) + '.json';
            document.body.appendChild(a); a.click();
            setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
            msg('Saved ' + a.download + '. Open it here any time with &#128194; Open file.');
        };
        var fi = document.getElementById('wiFile');
        document.getElementById('wiOpen').onclick = function () { fi.value = ''; fi.click(); };
        fi.onchange = function () {
            var files = Array.prototype.slice.call(fi.files || []), notes = [], left = files.length;
            if (!left) return;
            files.forEach(function (f) {
                var rd = new FileReader();
                rd.onload = function () {
                    var j = null;
                    try { j = JSON.parse(rd.result); } catch (x) {}
                    if (!j) notes.push(esc(f.name) + ': not a file this page can read.');
                    else if (j.app === 'PolishBid-WhatIf') {
                        if (j.bidYear && j.bidYear !== D.year) notes.push(esc(f.name) + ': made for the ' + j.bidYear + ' bid, not ' + D.year + '. Skipped.');
                        else { W.swaps = W.swaps.concat(j.swaps || []); W.plans = W.plans.concat(j.plans || []); notes.push('Opened what-if ' + esc(f.name) + '.'); }
                    } else if (j.app === 'PolishBid-YourEdit' && j.line) {
                        if (j.bidYear && j.bidYear !== D.year) notes.push(esc(f.name) + ': a plan for the ' + j.bidYear + ' bid, not ' + D.year + '. Skipped.');
                        else { W.plans.push({ name: f.name, plan: j }); notes.push('Opened plan ' + esc(f.name) + '.'); }
                    } else notes.push(esc(f.name) + ': not a Your Edit plan or a what-if file.');
                    if (--left === 0) { msg(notes.join('<br>')); update(); }
                };
                rd.onerror = function () { notes.push(esc(f.name) + ': could not be read.'); if (--left === 0) { msg(notes.join('<br>')); update(); } };
                rd.readAsText(f);
            });
        };
        update();
        window.__crewWhatIf = { W: function () { return W; }, M: function () { return M; }, cur: function () { return cur; }, results: function () { return results; } };
    }

    function crewOpen(html) {
        if (!html) return;
        const w = openPrintWindow('');
        if (!w) return;
        w.document.open(); w.document.write(html); w.document.close();
    }
    function showWhoIWorkWith(lineKey) {
        lineKey = lineKey || currentCalendarLine;
        if (!lineKey) return;
        if (!swapDataReady()) { alert('The line patterns are still loading. Try again in a few seconds.'); return; }
        crewOpen(buildWhoIWorkWithHTML(lineKey, 'main'));
    }
    function showWhoWorksWithWhom() {
        if (!swapDataReady()) { alert('The line patterns are still loading. Try again in a few seconds.'); return; }
        crewOpen(buildWhoWorksWithWhomHTML('main'));
    }

    // Runs inside Your Edit (copied in with .toString()): who would I work with, using this plan?
    function whoWouldIWorkWith() {
        var total = asTotalDays(), dates = [];
        for (var i = 0; i < total; i++) dates.push(asDateOf(i));
        var keys = Object.keys(allLinesData).sort(function (a, b) {
            var la = allLinesData[a], lb = allLinesData[b];
            if (la.lineDesc !== lb.lineDesc) return la.lineDesc === 'SSOM' ? -1 : 1;
            return (la.displayNum || 0) - (lb.displayNum || 0);
        });
        var mi = keys.indexOf(CURRENT_LINE);
        if (mi < 0) { alert('Could not find your line.'); return; }
        var L = keys.map(function (k) { return { k: k, num: String(allLinesData[k].displayNum), desc: allLinesData[k].lineDesc, by: CREW_BIDDERS[k] || '' }; });
        var base = keys.map(function (k) { return dates.map(function (d) { return CREW.startOf(lineCodeOn(k, d)); }); });
        var cur = base.map(function (a) { return a.slice(); });
        dates.forEach(function (d, i) {
            var c = document.querySelector('.shift-cell[data-date="' + d + '"]');
            if (c) cur[mi][i] = CREW.startOf(c.textContent.trim());
        });
        var pNames = [];
        swapPartners.forEach(function (p) {
            var j = keys.indexOf(p.lineKey);
            if (j < 0) return;
            var changed = false;
            dates.forEach(function (d, i) { var v = CREW.startOf(partnerDayText(p, d)); if (v !== cur[j][i]) changed = true; cur[j][i] = v; });
            if (changed) pNames.push('L' + p.displayNum);
        });
        var mine = 0;
        for (var x = 0; x < total; x++) if (cur[mi][x] !== base[mi][x]) mine++;
        var holIdx = [];
        dates.forEach(function (d, i) { if (CREW_HOL[d]) holIdx.push(i); });
        var note = mine || pNames.length
            ? 'Using your plan for Line ' + allLinesData[CURRENT_LINE].displayNum + (pNames.length ? ' and your changes on ' + pNames.join(', ') : '') + '. Everyone else is as bid.'
            : 'You have not changed anything yet, so this matches the lines as bid. Make swaps or add time off, then click the button again.';
        var ld = CREW.lineData(L, base, cur, mi, dates, holIdx, CREW_HOL, CURRENT_BID_YEAR, true, note, true);
        ld.from = 'youredit';
        var html = CREW.linePageDoc(ld);
        var w = window.open('', '_blank');
        if (!w) { alert('Your browser blocked the new tab. Allow pop-ups for this site and try again.'); return; }
        w.document.open(); w.document.write(html); w.document.close();
    }

    function openAutoSwapFromCompare(lineA, lineB) {
        const type = currentSwapCategory === 'twoDayPickup' ? '2d' : '57';
        try { sessionStorage.setItem('yourEditAutoSwap', JSON.stringify({ line: lineA, partner: lineB, type: type })); } catch (e) {}
        hideSwapCompare();
        exportYearOverviewHTML(lineA);
    }

    // Print windows: tell the user if the browser blocked the pop-up (used to fail silently)
    function openPrintWindow(features) {
        const w = window.open('', '_blank', features || '');
        if (!w) {
            alert('Your browser blocked the print window. Allow pop-ups for this site, then click Print again.');
            return null;
        }
        return w;
    }
    function hideSwapCompare() { document.getElementById('swapCompareModal').classList.remove('show'); }

    function printSwapCompare() {
        const content = document.getElementById('swapCompareContent').innerHTML;
        const categoryTitle = currentSwapCategory === 'fiveSevenOff' ? '5 On / 7 Off Swaps' : '2-Day Pickup Swaps';
        const printWindow = openPrintWindow('width=800,height=600');
        if (!printWindow) return;
        printWindow.document.write(`
            <!DOCTYPE html>
            <html>
            <head>
                <title>Swap Compatibility - ${categoryTitle}</title>
                <style>
                    * { margin: 0; padding: 0; box-sizing: border-box; }
                    html, body {
                        height: 100%;
                        margin: 0;
                        padding: 0;
                    }
                    body {
                        font-family: Arial, sans-serif;
                        background: white;
                        padding: 15px;
                        font-size: 9px;
                        display: flex;
                        flex-direction: column;
                        height: 100vh;
                    }
                    h3 {
                        color: #e94560;
                        margin-bottom: 5px;
                        font-size: 14px;
                        text-align: center;
                        flex-shrink: 0;
                    }
                    h4 {
                        color: #e94560;
                        margin: 8px 0 5px 0;
                        font-size: 11px;
                    }
                    .content-wrapper {
                        flex: 1;
                        display: flex;
                        flex-direction: column;
                        overflow: hidden;
                    }
                    @media print {
                        @page {
                            size: portrait;
                            margin: 0.3in;
                        }
                        html, body {
                            height: 100%;
                            margin: 0;
                            padding: 0;
                        }
                        body {
                            padding: 0;
                            height: 100vh;
                            display: flex;
                            flex-direction: column;
                        }
                        h3 {
                            flex-shrink: 0;
                        }
                        .content-wrapper {
                            flex: 1;
                            display: flex;
                            flex-direction: column;
                            overflow: visible;
                            height: calc(100vh - 30px);
                        }
                        .swap-section {
                            flex: 1;
                            display: flex;
                            flex-direction: column;
                        }
                        .pair-container {
                            display: flex;
                            flex-direction: column;
                            gap: 3px;
                        }
                    }
                </style>
            </head>
            <body>
                <h3>🔄 Swap Compatibility Analyzer - ${categoryTitle}</h3>
                <div class="content-wrapper">
                    ${content}
                </div>
            </body>
            </html>
        `);
        printWindow.document.close();
        printWindow.focus();
        setTimeout(() => printWindow.print(), 250);
    }

    function showCalendar(lineNbr) {
        const calData = ALL_LINES_CALENDAR[lineNbr];
        if (!calData) return;

        currentCalendarLine = lineNbr; // Store current line for link generation (composite key)

        // Parse composite key for display
        const parsed = parseLineKey(lineNbr);
        const displayNum = parsed.number;
        const lineType = parsed.type;

        // Find who this line is assigned to
        let assignedTo = '';
        for (const [key, assignedLine] of Object.entries(assignments)) {
            if (assignedLine === lineNbr) {
                const name = getNameFromKey(key);
                assignedTo = ` - ${name}`;
                break;
            }
        }

        document.getElementById('calendarTitle').textContent = `Year Calendar - Line ${displayNum} (${lineType})${assignedTo}`;
        (function () {
            var el = document.getElementById('calendarWorkDays');
            var n = getLineWorkDays(lineNbr);
            if (!el) return;
            if (n === null) { el.textContent = ''; return; }
            el.className = 'wd-badge-inline ' + workDaysClass(n);
            el.textContent = n + ' days';
            el.removeAttribute('title');
            el.setAttribute('data-wd-line', lineNbr);
        })();

        const grid = document.getElementById('calendarGrid');
        grid.innerHTML = '';

        // Use dynamic months from BID_CONFIG, with fallback to 2026-2027
        const months = (typeof BID_CONFIG !== 'undefined')
            ? BID_CONFIG.getMonthsArray()
            : [
                { name: 'April 2026', year: 2026, month: 3 },
                { name: 'May 2026', year: 2026, month: 4 },
                { name: 'June 2026', year: 2026, month: 5 },
                { name: 'July 2026', year: 2026, month: 6 },
                { name: 'August 2026', year: 2026, month: 7 },
                { name: 'September 2026', year: 2026, month: 8 },
                { name: 'October 2026', year: 2026, month: 9 },
                { name: 'November 2026', year: 2026, month: 10 },
                { name: 'December 2026', year: 2026, month: 11 },
                { name: 'January 2027', year: 2027, month: 0 },
                { name: 'February 2027', year: 2027, month: 1 },
                { name: 'March 2027', year: 2027, month: 2 }
            ];

        function getShiftColor(shift) {
            if (shift === '--' || shift === '-' || !shift) {
                return { bg: '#FFFFFF', text: '#000', isOffDay: true };
            }
            return { bg: '#FFC000', text: '#000', isOffDay: false };
        }

        months.forEach(m => {
            const monthBlock = document.createElement('div');
            monthBlock.className = 'month-block';

            const title = document.createElement('div');
            title.className = 'month-title';
            title.textContent = m.name;
            monthBlock.appendChild(title);

            const header = document.createElement('div');
            header.className = 'month-header';
            ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].forEach(d => {
                const span = document.createElement('span');
                span.textContent = d;
                header.appendChild(span);
            });
            monthBlock.appendChild(header);

            const daysContainer = document.createElement('div');
            daysContainer.className = 'month-days';

            const firstDay = new Date(m.year, m.month, 1);
            const lastDay = new Date(m.year, m.month + 1, 0);
            const startDayOfWeek = firstDay.getDay();

            for (let i = 0; i < startDayOfWeek; i++) {
                const empty = document.createElement('div');
                empty.className = 'cal-day empty';
                daysContainer.appendChild(empty);
            }

            for (let day = 1; day <= lastDay.getDate(); day++) {
                const dateKey = `${m.year}-${m.month + 1}-${day}`;
                const dayData = calData.days[dateKey] || { s: '--', b: 0 };
                const holiday = HOLIDAYS[dateKey];
                const isBalanceDay = dayData.b === 1;
                const myLifeInfo = isMyLifeDate(dateKey);

                const colors = getShiftColor(dayData.s);

                let bgColor = colors.bg;
                let textColor = colors.text;
                if (isBalanceDay) {
                    bgColor = '#FF0000';
                    textColor = '#FFFFFF';
                }
                const isLYB = dayData.b === 2;
                if (isLYB) { bgColor = LYB_BG; textColor = '#FFFFFF'; }

                const dayCell = document.createElement('div');
                dayCell.className = 'cal-day' + (holiday ? ' holiday' : '') + (colors.isOffDay && !isBalanceDay ? ' off-day' : '') + (myLifeInfo ? ' mylife-day' : '');
                if (myLifeInfo) {
                    dayCell.title = myLifeInfo.label + (myLifeInfo.priority === 'must' ? ' (Must Have Off)' : ' (Prefer Off)');
                }
                dayCell.style.background = bgColor;
                dayCell.style.color = textColor;

                const dayNum = document.createElement('span');
                dayNum.className = 'day-num';
                dayNum.textContent = day;
                dayCell.appendChild(dayNum);

                const shiftCode = document.createElement('span');
                shiftCode.className = 'shift-code';
                shiftCode.textContent = isLYB ? 'LYB' : dayData.s;
                if (isLYB) dayCell.title = 'Leap Year Balance day off (was ' + (dayData.was || '') + ')';
                dayCell.appendChild(shiftCode);

                if (holiday) {
                    const tag = document.createElement('span');
                    tag.className = 'holiday-tag';
                    tag.textContent = holiday;
                    dayCell.appendChild(tag);
                }

                daysContainer.appendChild(dayCell);
            }

            monthBlock.appendChild(daysContainer);
            grid.appendChild(monthBlock);
        });

        // Always show calendar grid view by default
        document.getElementById('calendarGrid').style.display = 'grid';
        document.getElementById('traditionalView').style.display = 'none';

        document.getElementById('calendarModal').classList.add('show');
    }

    function hideCalendar() {
        document.getElementById('calendarModal').classList.remove('show');
    }
    
    function exportCurrentLineICS() {
        if (currentCalendarLine) {
            exportLineToICS(currentCalendarLine);
        }
    }

    function exportCurrentLineExcel() {
        if (currentCalendarLine) {
            exportLineToExcel(currentCalendarLine);
        }
    }

    function exportLineToExcel(lineNbr) {
        const calData = ALL_LINES_CALENDAR[lineNbr];
        if (!calData) {
            alert('Calendar data not found for line ' + lineNbr);
            return;
        }

        const lineData = ANNUAL_BID.find(l => l.lineNbr === lineNbr || l.lineNbr === String(lineNbr));
        if (!lineData) {
            alert('Line data not found');
            return;
        }

        const bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;
        const displayNum = lineData.lineNbr;
        const lineType = lineData.lineDesc || 'Unknown';

        // Create workbook
        const wb = XLSX.utils.book_new();

        // Sheet 1: Calendar Data
        const calendarRows = [];

        // Header row
        calendarRows.push(['Line ' + displayNum + ' (' + lineType + ') - ' + bidYear + '-' + (bidYear + 1) + ' Schedule']);
        calendarRows.push([]); // Empty row
        calendarRows.push(['Date', 'Day of Week', 'Shift', 'Holiday']);

        // Get holiday info
        const holidaysObj = window.HOLIDAYS || {};
        const patternMap = window.HOLIDAY_PATTERN_MAP || {};

        // Sort dates and add rows
        const sortedDates = Object.keys(calData.days).sort((a, b) => {
            return new Date(a.replace(/-/g, '/')) - new Date(b.replace(/-/g, '/'));
        });

        const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

        sortedDates.forEach(dateStr => {
            const dayData = calData.days[dateStr];
            const dateObj = new Date(dateStr.replace(/-/g, '/'));
            const dayOfWeek = dayNames[dateObj.getDay()];
            const shift = dayData.s || '--';

            // Check if it's a holiday
            let holidayName = '';
            const holidayAbbrev = holidaysObj[dateStr];
            if (holidayAbbrev && patternMap[holidayAbbrev]) {
                holidayName = patternMap[holidayAbbrev].name || holidayAbbrev;
            }

            // Format date nicely
            const formattedDate = dateObj.toLocaleDateString('en-US', {
                weekday: 'short',
                month: 'short',
                day: 'numeric',
                year: 'numeric'
            });

            calendarRows.push([formattedDate, dayOfWeek, shift, holidayName]);
        });

        const ws1 = XLSX.utils.aoa_to_sheet(calendarRows);

        // Set column widths
        ws1['!cols'] = [
            { wch: 20 }, // Date
            { wch: 12 }, // Day of Week
            { wch: 10 }, // Shift
            { wch: 20 }  // Holiday
        ];

        XLSX.utils.book_append_sheet(wb, ws1, 'Schedule');

        // Sheet 2: Summary
        const summaryRows = [];
        summaryRows.push(['Line ' + displayNum + ' Summary']);
        summaryRows.push([]);
        summaryRows.push(['Line Type:', lineType]);
        summaryRows.push(['Bid Year:', bidYear + '-' + (bidYear + 1)]);
        summaryRows.push([]);

        // Calculate stats
        let workDays = 0, offDays = 0, holidaysOff = 0;
        sortedDates.forEach(dateStr => {
            const dayData = calData.days[dateStr];
            if (dayData.s === '--') {
                offDays++;
                if (holidaysObj[dateStr]) holidaysOff++;
            } else {
                workDays++;
            }
        });

        summaryRows.push(['Statistics:']);
        summaryRows.push(['Work Days:', workDays]);
        summaryRows.push(['Off Days:', offDays]);
        summaryRows.push(['Holidays Off:', holidaysOff + ' of ' + getHolidayTotal()]);
        summaryRows.push([]);

        // 12-Day Pattern
        summaryRows.push(['12-Day Pattern:']);
        summaryRows.push(['Day 1', 'Day 2', 'Day 3', 'Day 4', 'Day 5', 'Day 6', 'Day 7', 'Day 8', 'Day 9', 'Day 10', 'Day 11', 'Day 12']);
        summaryRows.push(lineData.days);
        summaryRows.push([]);

        // Holiday Schedule
        summaryRows.push(['Holiday Schedule:']);
        summaryRows.push(['Holiday', 'Date', 'Status']);

        Object.keys(patternMap).forEach(abbrev => {
            const h = patternMap[abbrev];
            if (h && h.date) {
                const dayData = calData.days[h.date];
                const isOff = dayData && dayData.s === '--';
                summaryRows.push([h.name || abbrev, h.fullDate || h.date, isOff ? 'OFF' : 'WORK']);
            }
        });

        const ws2 = XLSX.utils.aoa_to_sheet(summaryRows);
        ws2['!cols'] = [
            { wch: 15 },
            { wch: 15 },
            { wch: 10 }
        ];

        XLSX.utils.book_append_sheet(wb, ws2, 'Summary');

        // Sheet 3: Year Overview (compact printable format matching user's Excel template)
        const yearOverviewRows = [];
        const dayAbbrevs = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

        // Row 1: Empty
        yearOverviewRows.push([]);

        // Row 2: Title centered
        const titleRow = new Array(34).fill(null);
        titleRow[15] = bidYear + '/' + (bidYear + 1) + ' LINE NUMBER ' + displayNum;
        yearOverviewRows.push(titleRow);

        // Row 3: Empty
        yearOverviewRows.push([]);

        // Build month rows (Apr through Mar) - exactly matching the format
        const monthOrder = [3, 4, 5, 6, 7, 8, 9, 10, 11, 0, 1, 2]; // Apr=3 through Mar=2
        const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

        monthOrder.forEach(monthIdx => {
            const year = monthIdx >= 3 ? bidYear : bidYear + 1;
            const daysInMonth = new Date(year, monthIdx + 1, 0).getDate();
            const monthAbbrev = monthNames[monthIdx];

            // Row A: Day numbers header (1-31)
            const dayNumRow = [null]; // Column A empty
            for (let d = 1; d <= 31; d++) {
                dayNumRow.push(d <= daysInMonth ? d : null);
            }
            yearOverviewRows.push(dayNumRow);

            // Row B: Day of week abbreviations
            const dowRow = [null]; // Column A empty
            for (let d = 1; d <= 31; d++) {
                if (d <= daysInMonth) {
                    const date = new Date(year, monthIdx, d);
                    dowRow.push(dayAbbrevs[date.getDay()]);
                } else {
                    dowRow.push(null);
                }
            }
            yearOverviewRows.push(dowRow);

            // Row C: Month label + Shift codes + Month label
            const shiftRow = [monthAbbrev]; // Month on left
            for (let d = 1; d <= 31; d++) {
                if (d <= daysInMonth) {
                    const dateStr = year + '-' + (monthIdx + 1) + '-' + d;
                    const dayData = calData.days[dateStr];
                    shiftRow.push(dayData ? dayData.s : '--');
                } else {
                    shiftRow.push(null);
                }
            }
            shiftRow.push(monthAbbrev); // Month on right
            yearOverviewRows.push(shiftRow);

            // Row D: Empty row between months
            yearOverviewRows.push([]);
        });

        // Footer: Day numbers (1-31)
        const footerRow = [null];
        for (let d = 1; d <= 31; d++) {
            footerRow.push(d);
        }
        yearOverviewRows.push(footerRow);

        const ws3 = XLSX.utils.aoa_to_sheet(yearOverviewRows);

        // Set column widths - narrow to fit on one landscape page
        const yearCols = [{ wch: 4 }]; // Column A: Month label
        for (let i = 1; i <= 31; i++) {
            yearCols.push({ wch: 5 }); // Columns B-AF: Day columns
        }
        yearCols.push({ wch: 4 }); // Column AG: Month label right
        ws3['!cols'] = yearCols;

        // Set row heights (compact)
        ws3['!rows'] = [];
        for (let i = 0; i < yearOverviewRows.length; i++) {
            ws3['!rows'].push({ hpt: 15 }); // 15 points height
        }

        // Set print area and settings
        const lastRow = yearOverviewRows.length;
        ws3['!printArea'] = { s: { r: 0, c: 0 }, e: { r: lastRow - 1, c: 33 } };

        // Page setup for landscape, fit to page, narrow margins
        ws3['!pageSetup'] = {
            orientation: 'landscape',
            fitToPage: true,
            fitToWidth: 1,
            fitToHeight: 1,
            paperSize: 1, // Letter
            scale: 100
        };

        ws3['!margins'] = {
            left: 0.25,
            right: 0.25,
            top: 0.5,
            bottom: 0.5,
            header: 0.3,
            footer: 0.3
        };

        XLSX.utils.book_append_sheet(wb, ws3, 'Year Overview');

        // Download the file
        const fileName = 'Line_' + displayNum + '_' + bidYear + '-' + (bidYear + 1) + '.xlsx';
        XLSX.writeFile(wb, fileName);
    }

    // Export full line data as HTML with tabs (Schedule, Summary, Year Overview)
    // Builds the Your Edit page for a line (returns the HTML, or nothing if the line isn't found)
    function buildYearOverviewHTML(lineNbr) {
        const calData = ALL_LINES_CALENDAR[lineNbr];
        if (!calData) {
            alert('Calendar data not found for line ' + lineNbr);
            return;
        }

        const lineData = ANNUAL_BID.find(l => l.lineNbr === lineNbr || l.lineNbr === String(lineNbr));
        if (!lineData) {
            alert('Line data not found');
            return;
        }

        const bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;
        const displayNum = lineData.lineNbr;
        const lineType = lineData.lineDesc || '';
        const dayAbbrevs = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        const monthOrder = [3, 4, 5, 6, 7, 8, 9, 10, 11, 0, 1, 2];
        const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

        // Get holiday info
        const holidaysObj = window.HOLIDAYS || {};
        const patternMap = window.HOLIDAY_PATTERN_MAP || {};

        // Build My Life dates for this bid year -> { 'Y-M-D': { p: 'must'|'prefer', l: 'label' } }
        const myLifeMap = (function () {
            const out = {};
            const start = new Date(bidYear, 3, 1), end = new Date(bidYear + 1, 2, 31);
            const put = (d, priority, label) => {
                if (d < start || d > end) return;
                const k = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
                const cur = out[k];
                if (!cur) { out[k] = { p: priority, l: label }; return; }
                if (priority === 'must') cur.p = 'must';
                if (label && cur.l.indexOf(label) === -1) cur.l += ' / ' + label;
            };
            const parse = s => { const a = String(s || '').split('-').map(Number); return a.length === 3 ? new Date(a[0], a[1] - 1, a[2]) : null; };
            (typeof loadMyLifeDates === 'function' ? loadMyLifeDates() : []).forEach(item => {
                const label = String(item.label || 'My Life date').slice(0, 80);
                const pri = item.priority === 'prefer' ? 'prefer' : 'must';
                if (item.type === 'range') {
                    const a = parse(item.start), b = parse(item.end);
                    if (!a || !b) return;
                    for (let d = new Date(a); d <= b; d.setDate(d.getDate() + 1)) put(new Date(d), pri, label);
                } else {
                    const d = parse(item.date);
                    if (d) put(d, pri, label);
                }
            });
            return out;
        })();
        const myLifeCount = Object.keys(myLifeMap).length;
        // Safe to embed in a <script>: no "<" can close the tag
        const myLifeJSON = JSON.stringify(myLifeMap).replace(/</g, '\\u003c');

        // Dynamically collect all desks from pattern data, organized by time groups
        function collectAllDesks() {
            const deskSets = {
                ssom: new Set(),
                som: {},  // Will be grouped by start hour
                m18: new Set(),
                other: new Set()
            };

            // Helper to extract start hour from desk code (middle 2 digits)
            function getStartHour(desk) {
                const match = desk.match(/[A-Z](\d{2})/);
                return match ? match[1] : '00';
            }

            // Helper to add SOM desk to correct time group
            function addSomDesk(desk) {
                const hour = getStartHour(desk);
                if (!deskSets.som[hour]) deskSets.som[hour] = new Set();
                deskSets.som[hour].add(desk);
            }

            // Try to get from PATTERN_METADATA.groups first (most authoritative)
            if (window.PATTERN_METADATA && window.PATTERN_METADATA.groups) {
                window.PATTERN_METADATA.groups.forEach(group => {
                    const groupName = (group.name || '').toUpperCase();
                    const desks = group.desks || [];
                    const pairOnly = group.pairOnly || [];

                    desks.concat(pairOnly).forEach(desk => {
                        if (!desk || desk === '--') return;

                        if (groupName.includes('SSOM')) {
                            // SSOM group - but M18 desks stay in M18
                            if (desk.startsWith('M18')) {
                                deskSets.m18.add(desk);
                            } else {
                                deskSets.ssom.add(desk);
                            }
                        } else if (desk.startsWith('M18')) {
                            deskSets.m18.add(desk);
                        } else if (['XX', 'XXX'].includes(desk)) {
                            deskSets.other.add(desk);
                        } else {
                            addSomDesk(desk);
                        }
                    });
                });
            }

            // Also scan ANNUAL_BID for any additional desks
            if (typeof ANNUAL_BID !== 'undefined') {
                ANNUAL_BID.forEach(line => {
                    (line.days || []).forEach(desk => {
                        if (!desk || desk === '--') return;

                        if (desk.startsWith('M18')) {
                            deskSets.m18.add(desk);
                        } else if (['XX', 'XXX'].includes(desk)) {
                            deskSets.other.add(desk);
                        } else if (desk.startsWith('E0') || desk === 'P12B' || desk === 'A06M' || desk === 'A09Z') {
                            deskSets.ssom.add(desk);
                        } else {
                            addSomDesk(desk);
                        }
                    });
                });
            }

            // Always include base desks as fallback
            const baseSSOM = ['E05A', 'A06M', 'A09Z', 'P12B'];
            baseSSOM.forEach(d => deskSets.ssom.add(d));
            deskSets.other.add('XX');
            deskSets.other.add('XXX');

            // Convert SOM time groups to sorted arrays
            const somByTime = {};
            Object.keys(deskSets.som).sort().forEach(hour => {
                somByTime[hour] = Array.from(deskSets.som[hour]).sort();
            });

            return {
                ssom: Array.from(deskSets.ssom).sort(),
                somByTime: somByTime,
                m18: Array.from(deskSets.m18).sort(),
                other: Array.from(deskSets.other).sort()
            };
        }

        const allDesks = collectAllDesks();

        // Build all desks array for COMP WORK popup
        const allDesksList = [
            ...allDesks.ssom,
            ...Object.values(allDesks.somByTime).flat(),
            ...allDesks.m18,
            ...allDesks.other.filter(d => d !== 'XX' && d !== 'XXX')
        ].sort();

        // Build shift palette HTML dynamically with time-grouped SOM
        function buildShiftPaletteHTML(desks) {
            let html = '';

            // Row 1: SSOM desks
            html += '    <div class="drag-palette no-print" style="flex-wrap:wrap;">\n';
            html += '        <span style="font-weight:bold; margin-right:5px;">SSOM:</span>\n';
            desks.ssom.forEach(desk => {
                html += '        <div class="drag-item shift" draggable="true" data-value="' + desk + '" data-type="shift">' + desk + '</div>\n';
            });
            html += '    </div>\n';

            // Row 2: SOM desks grouped by start time
            html += '    <div class="drag-palette no-print" style="flex-wrap:wrap;">\n';
            html += '        <span style="font-weight:bold; margin-right:5px;">SOM:</span>\n';
            const timeGroups = Object.keys(desks.somByTime).sort();
            timeGroups.forEach((hour, idx) => {
                if (idx > 0) {
                    html += '        <span style="margin-left:8px; border-left:2px solid #999; padding-left:8px; font-weight:bold; font-size:10px; color:#666;">' + hour + 'hr:</span>\n';
                } else {
                    html += '        <span style="font-weight:bold; font-size:10px; color:#666; margin-right:3px;">' + hour + 'hr:</span>\n';
                }
                desks.somByTime[hour].forEach(desk => {
                    html += '        <div class="drag-item shift" draggable="true" data-value="' + desk + '" data-type="shift">' + desk + '</div>\n';
                });
            });
            html += '    </div>\n';

            // Row 3: M18 desks + Other
            html += '    <div class="drag-palette no-print" style="flex-wrap:wrap;">\n';
            html += '        <span style="font-weight:bold; margin-right:5px;">M18:</span>\n';
            desks.m18.forEach(desk => {
                html += '        <div class="drag-item shift" draggable="true" data-value="' + desk + '" data-type="shift">' + desk + '</div>\n';
            });
            html += '        <span style="margin-left:10px; border-left:2px solid #999; padding-left:10px; font-weight:bold;">Other:</span>\n';
            desks.other.forEach(desk => {
                html += '        <div class="drag-item shift" draggable="true" data-value="' + desk + '" data-type="shift">' + desk + '</div>\n';
            });
            html += '    </div>\n';

            return html;
        }

        const shiftPaletteHTML = buildShiftPaletteHTML(allDesks);

        // Sort dates
        const sortedDates = Object.keys(calData.days).sort((a, b) => {
            return new Date(a.replace(/-/g, '/')) - new Date(b.replace(/-/g, '/'));
        });

        // Calculate stats
        let workDays = 0, offDays = 0, holidaysOff = 0;
        sortedDates.forEach(dateStr => {
            const dayData = calData.days[dateStr];
            if (dayData.s === '--') {
                offDays++;
                if (holidaysObj[dateStr]) holidaysOff++;
            } else {
                workDays++;
            }
        });

        // Build HTML with tabs
        let html = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<title>Line ${displayNum} - ${bidYear}/${bidYear + 1}</title>
<script src="https://flint-river.github.io/SOM-BID/html2pdf.bundle.min.js"></script>
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: Arial, sans-serif; font-size: 12px; padding: 10px; background: #fff; }
@page { size: landscape; margin: 0.25in; }
@page letter { size: 11in 8.5in; margin: 0.25in; }
@page legal { size: 14in 8.5in; margin: 0.25in; }
@media print {
    html, body { width: 100%; margin: 0; padding: 0; }
    body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .no-print { display: none !important; }
    .tab-content { display: none !important; }
    .tab-content.print-this { display: block !important; }
    .year-table { flex: 1; height: auto !important; }
    .title { margin: 3px 0 !important; font-size: 16px !important; }
    /* Summary tab print styles - fit on one page */
    #summary.print-this { page-break-after: avoid; }
    #summary.print-this .summary-section { max-width: 100%; margin: 0; page-break-inside: avoid; }
    #summary.print-this .summary-section h3 { padding: 4px 8px; margin-bottom: 5px; font-size: 12px; }
    #summary.print-this .summary-table { margin-bottom: 8px; }
    #summary.print-this .summary-table td { padding: 3px 6px; font-size: 10px; }
    #summary.print-this .summary-table .label { width: 120px; }
    #summary.print-this .pattern-table td { padding: 4px; min-width: 35px; font-size: 9px; }
    #summary.print-this .title { font-size: 14px !important; margin: 5px 0 !important; }
    /* Prevent blank second page */
    body.print-summary, body.print-summary html { height: auto !important; min-height: 0 !important; overflow: visible !important; }
    body.print-summary .tabs, body.print-summary .toolbar { display: none !important; }
}
@page summary { size: portrait; margin: 0.3in; }
body.print-summary { page: summary; }
body.print-letter { page: letter; }
body.print-legal { page: legal; }
body.print-letter .year-table td.shift-cell { height: 22px; font-size: 10px; }
body.print-letter .year-table td.dow { font-size: 8px; height: 14px; }
body.print-letter .year-table td.day-num { font-size: 9px; height: 14px; }
body.print-legal .year-table td.shift-cell { height: 30px; font-size: 12px; }
body.print-legal .year-table td.dow { font-size: 10px; height: 18px; }
body.print-legal .year-table td.day-num { font-size: 11px; height: 18px; }
.toolbar { margin-bottom: 10px; text-align: center; }
.toolbar button { padding: 8px 16px; margin: 0 5px; cursor: pointer; font-size: 12px; }
.tab-header { text-align: right; margin-bottom: 5px; }
.tab-header button { padding: 6px 14px; cursor: pointer; font-size: 12px; background: #0066cc; color: white; border: none; border-radius: 4px; }
.tab-header button:hover { background: #0055aa; }
.tabs { display: flex; gap: 5px; margin-bottom: 10px; border-bottom: 2px solid #0066cc; padding-bottom: 5px; }
.tab-btn { padding: 10px 20px; cursor: pointer; border: 1px solid #ccc; background: #f0f0f0; border-radius: 5px 5px 0 0; font-size: 14px; font-weight: bold; }
.tab-btn.active { background: #0066cc; color: white; border-color: #0066cc; }
.tab-content { display: none; }
.tab-content.active { display: block; }
.title { text-align: center; font-size: 18px; font-weight: bold; margin: 10px 0; }

/* Schedule tab styles */
.schedule-table { width: 100%; max-width: 800px; margin: 0 auto; }
.schedule-table th, .schedule-table td { border: 1px solid #888; padding: 6px 10px; text-align: left; }
.schedule-table th { background: #0066cc; color: white; }
.schedule-table tr:nth-child(even) { background: #f5f5f5; }
.schedule-table .work { background: #00FFFF; }
.schedule-table .off { background: #00FF00; }
.schedule-table .holiday { background: #FFD700; }

/* Summary tab styles */
.summary-section { max-width: 800px; margin: 0 auto 20px auto; }
.summary-section h3 { background: #0066cc; color: white; padding: 8px 12px; margin-bottom: 10px; }
.summary-table { width: 100%; margin-bottom: 20px; }
.summary-table td { border: 1px solid #888; padding: 8px; }
.summary-table .label { background: #e0e0e0; font-weight: bold; width: 150px; }
.pattern-table td { border: 1px solid #888; padding: 8px; text-align: center; min-width: 50px; }
.pattern-table .header { background: #87CEEB; font-weight: bold; }
.pattern-table .work { background: #00FFFF; }
.pattern-table .off { background: #00FF00; }

/* Year Overview styles */
.year-table { border-collapse: collapse; width: 100%; table-layout: fixed; }
.year-table td { border: 1px solid #888; text-align: center; padding: 2px; font-size: 10px; }
.year-table td:focus { outline: 2px solid #0066cc; background: #ffffcc !important; }
.month-label { font-weight: bold; background: #E0E0E0; width: 35px; }
.day-num { background: #87CEEB; font-weight: bold; }
.dow { background: #F5F5F5; font-size: 9px; }
.work { background: #00FFFF; }
.off { background: #00FF00; }
.shift-cell { height: 22px; font-weight: bold; }
/* Build My Life days: heart in the corner + pink ring (must = solid pink, prefer = light pink) */
.shift-cell.mylife { position: relative; box-shadow: inset 0 0 0 2px #e91e63; }
.shift-cell.mylife::after { content: "\\2665"; position: absolute; top: 0; right: 1px; font-size: 10px; line-height: 1; color: #e91e63; font-weight: normal; }
.shift-cell.mylife.mylife-prefer { box-shadow: inset 0 0 0 2px #f48fb1; }
.shift-cell.mylife.mylife-prefer::after { color: #f48fb1; }
#myLifePanel { display: none; position: fixed; z-index: 20000; top: 70px; left: 50%; transform: translateX(-50%); background: #fff; color: #222; border: 2px solid #db2777; border-radius: 10px; padding: 16px 20px; width: 560px; max-width: 95vw; max-height: 80vh; overflow: auto; box-shadow: 0 10px 30px rgba(0,0,0,0.4); font-family: Arial, sans-serif; font-size: 14px; }
#myLifePanel h3 { margin: 0 0 8px; color: #db2777; }
#myLifePanel table { border-collapse: collapse; width: 100%; margin: 8px 0; font-size: 13px; }
#myLifePanel td, #myLifePanel th { border-bottom: 1px solid #eee; padding: 4px 6px; text-align: left; }
#myLifePanel .row { margin: 8px 0; }
#myLifePanel button { padding: 6px 14px; border: none; border-radius: 5px; cursor: pointer; font-weight: bold; }
@media print { #myLifePanel { display: none !important; } }
#autoSwapPanel { display: none; position: fixed; z-index: 20000; top: 40px; left: 50%; transform: translateX(-50%); background: #fff; color: #222; border: 3px solid #7c3aed; border-radius: 10px; padding: 14px 18px; width: 660px; max-width: 96vw; max-height: 88vh; overflow: auto; box-shadow: 0 10px 30px rgba(0,0,0,0.45); font-family: Arial, sans-serif; font-size: 13px; }
@media print { #autoSwapPanel { display: none !important; } }
.drag-palette { display: flex; gap: 8px; justify-content: flex-start; margin: 8px 0; padding: 8px 10px; background: #f0f0f0; border-radius: 8px; align-items: center; }
.instructions { background: #e8f4fc; border: 1px solid #0066cc; border-radius: 8px; padding: 10px 15px; margin: 10px 0; font-size: 11px; color: #333; }
.instructions b { color: #0066cc; }
.drag-item { padding: 8px 16px; border-radius: 4px; cursor: grab; font-weight: bold; font-size: 12px; border: 2px solid #333; user-select: none; transition: all 0.15s ease; }
.drag-item:active { cursor: grabbing; }
.drag-item.sticky-selected { outline: 3px solid #ff0000; box-shadow: 0 0 12px rgba(255,0,0,0.6); transform: scale(1.05); cursor: pointer; }
.shift-cell.range-selected { outline: 3px dashed #9b59b6 !important; background: rgba(155,89,182,0.3) !important; }
.drag-item.vac { background: #FF69B4; color: #000; }
.drag-item.hol { background: #FFD700; color: #000; }
.drag-item.ppt { background: #9370DB; color: #fff; }
.drag-item.ptd { background: #D2B48C; color: #000; }
.drag-item.off { background: #00FF00; color: #000; }
.drag-item.special { background: #FF4500; color: #fff; }
.drag-item.training { background: #4169E1; color: #fff; }
.drag-item.swapoff { background: #32CD32; color: #000; }
.drag-item.compoff { background: #98FB98; color: #000; }
.drag-item.compwork { background: #FFA500; color: #000; }
.drag-item.shift { background: #00BFFF; color: #000; border: 2px solid #0066cc; }
.shift-cell.vac { background: #FF69B4 !important; }
.shift-cell.hol { background: #FFD700 !important; }
.shift-cell.ppt { background: #9370DB !important; color: #fff; }
.shift-cell.ptd { background: #D2B48C !important; color: #000; }
.shift-cell.lyb { background: #0d9488 !important; color: #fff; font-weight: bold; }
.shift-cell.special { background: #FF4500 !important; color: #fff; }
.shift-cell.training { background: #4169E1 !important; color: #fff; }
/* Swapped days keep the normal colors (the SW- text marks the swap): SW-shift = work color, SW-OFF = off-day green */
.shift-cell.swap { background: #00FFFF !important; }
.shift-cell.swapoff { background: #00FF00 !important; }
.shift-cell.compoff { background: #98FB98 !important; }
.shift-cell.compwork { background: #FFA500 !important; }
.shift-cell.ot { background: #FFA500 !important; }
.shift-cell.dt { background: #FF6347 !important; }
.shift-cell.drag-over { outline: 3px dashed #0066cc; }
.shift-cell.swap-selected { outline: 3px solid #e74c3c !important; background: #ffcccc !important; }
.compare-cell.swap-target { cursor: pointer; }
.compare-cell.swap-target:hover { outline: 3px dashed #27ae60; }
.compare-row { display: none; }
.compare-row.visible { display: table-row; }
.compare-row td { background: #ffe4b5 !important; font-size: 9px; height: 18px; }
.compare-row .month-label { background: #ff8c00 !important; color: #fff; font-weight: bold; cursor: pointer; }
.compare-row[data-slot="1"] .month-label { background: #0d9488 !important; }
.compare-row[data-slot="2"] .month-label { background: #7c3aed !important; }
.compare-row.active-row .month-label { box-shadow: inset 0 0 0 2px #fff; text-decoration: underline; }
.compare-row + .compare-row td { border-top: 1px solid #e0b877; }
.compare-row .compare-cell { cursor: grab; }
.compare-row .compare-cell:hover { outline: 2px solid #9b59b6; }
.compare-row .compare-cell.off-day { background: #ffd89b !important; color: #999; }
/* Partner row stays all beige; the SW- text marks swapped days */
.compare-row td.compare-cell.cmp-got  { background: #ffe4b5 !important; color: #000 !important; }  /* you gave them your shift */
.compare-row td.compare-cell.cmp-gave { background: #ffe4b5 !important; color: #000 !important; }  /* they gave their shift to you */
.compare-row td.compare-cell.cmp-edit { background: #ffe4b5 !important; color: #000 !important; font-weight: bold; text-decoration: underline dotted #b45309; }  /* a change you planned on their line */
.shift-cell.holiday-cell { font-weight: bold !important; border: 3px solid #FF0000 !important; }
.edit-btn { padding: 6px 12px; cursor: pointer; font-size: 11px; font-weight: bold; border: 1px solid #666; border-radius: 4px; background: #fff; margin-left: 5px; }
.edit-btn:hover { background: #e0e0e0; }
.reset-btn { background: #dc3545; color: white; border-color: #dc3545; }
.reset-btn:hover { background: #c82333; }
/* Custom dropdown for line selector */
.line-dropdown { position: relative; display: inline-block; min-width: 280px; }
.line-dropdown-selected { display: flex; align-items: center; padding: 6px 10px; background: #16213e; color: #4ecca3; border: 1px solid #4ecca3; border-radius: 5px; cursor: pointer; font-size: 12px; }
.line-dropdown-selected:hover { background: #1a2744; }
.line-dropdown-options { display: none; position: absolute; top: 100%; left: 0; width: 100%; max-height: 400px; overflow-y: auto; background: #16213e; border: 1px solid #4ecca3; border-radius: 5px; z-index: 1000; margin-top: 2px; }
.line-dropdown-options.show { display: block; }
.line-dropdown-option { display: flex; flex-direction: column; padding: 8px 10px; cursor: pointer; border-bottom: 1px solid #333; }
.line-dropdown-option:hover { background: #2d4a6f; }
.line-dropdown-option:last-child { border-bottom: none; }
.line-dropdown-option .line-name { color: #4ecca3; font-weight: bold; font-size: 11px; margin-bottom: 4px; }
.line-dropdown-option .line-pattern { display: flex; gap: 1px; flex-wrap: nowrap; }
.line-dropdown-option .pattern-day { width: 24px; height: 18px; display: flex; align-items: center; justify-content: center; font-size: 8px; font-weight: bold; border-radius: 2px; }
.line-dropdown-option .pattern-day.off { background: #00FF00; color: #000; }
.line-dropdown-option .pattern-day.work { background: #FFC000; color: #000; }
.line-dropdown-clear { padding: 8px 10px; color: #888; cursor: pointer; border-bottom: 1px solid #333; }
.line-dropdown-clear:hover { background: #2d4a6f; color: #fff; }

/* Subtle/Print-friendly color scheme */
body.subtle-colors .work, body.subtle-colors .schedule-table .work, body.subtle-colors .pattern-table .work { background: #B8E0E0 !important; }
body.subtle-colors .off, body.subtle-colors .schedule-table .off, body.subtle-colors .pattern-table .off { background: #C8E8C8 !important; }
body.subtle-colors .shift-cell.vac, body.subtle-colors .drag-item.vac { background: #F0C8D8 !important; }
body.subtle-colors .shift-cell.hol, body.subtle-colors .drag-item.hol { background: #F5E8C0 !important; }
body.subtle-colors .shift-cell.ppt, body.subtle-colors .drag-item.ppt { background: #D8D0E8 !important; color: #333 !important; }
body.subtle-colors .shift-cell.ptd, body.subtle-colors .drag-item.ptd { background: #EDE3D3 !important; color: #333 !important; }
body.subtle-colors .shift-cell.special, body.subtle-colors .drag-item.special { background: #F5D0C0 !important; color: #333 !important; }
body.subtle-colors .shift-cell.training, body.subtle-colors .drag-item.training { background: #E0E0B0 !important; color: #333 !important; }
body.subtle-colors .drag-item.swap { background: #D0E8F0 !important; }
body.subtle-colors .drag-item.swapoff { background: #E8F0D0 !important; }
body.subtle-colors .shift-cell.swap { background: #B8E0E0 !important; }
body.subtle-colors .shift-cell.swapoff { background: #C8E8C8 !important; }
body.subtle-colors .shift-cell.compoff, body.subtle-colors .drag-item.compoff { background: #F0E8D8 !important; }
body.subtle-colors .shift-cell.compwork, body.subtle-colors .drag-item.compwork { background: #E0D8F0 !important; }
body.subtle-colors .shift-cell.ot { background: #F8E8B0 !important; }
body.subtle-colors .shift-cell.dt { background: #F0D8D8 !important; }
body.subtle-colors .line-dropdown-option .pattern-day.off { background: #C8E8C8 !important; }
body.subtle-colors .line-dropdown-option .pattern-day.work { background: #F5E0B0 !important; }
</style>
</head>
<body>
<div class="toolbar no-print">
    <button onclick="goBackToMain()" style="background:#6c757d; color:white; font-weight:bold;">&#8592; Back to Main Bid Page</button>
    <button onclick="savePlan()" title="Download your plan as a file you can open again later (Ctrl+S)" style="background:#28a745; color:white; font-weight:bold; margin-left:10px;">💾 SAVE</button>
    <button onclick="openPlanPicker()" title="Load a plan file you saved before" style="background:#2563eb; color:white; font-weight:bold; margin-left:6px;">📂 OPEN</button>
    <button onclick="whoWouldIWorkWith()" title="See who you would work with using this plan (swaps, time off and your partner changes). Private: nothing is saved or shared." style="background:#0e7490; color:white; font-weight:bold; margin-left:6px;">👥 Who would I work with?</button>
    <button onclick="saveExcel()" title="Download this year as an Excel file (.xlsx) to view, print or share. To reopen your plan here later, use SAVE / OPEN." style="background:#107c41; color:white; font-weight:bold; margin-left:6px;">📊 EXCEL</button>
    <input type="file" id="planFileInput" accept=".json,application/json" style="display:none" onchange="onPlanFileChosen(this)">
    <span style="margin-left:15px; border-left:2px solid #ccc; padding-left:15px; display:flex; align-items:center; gap:8px;">
        <label style="font-weight:bold; color:#333;">Switch Line:</label>
        <div class="line-dropdown" id="lineDropdown">
            <div class="line-dropdown-selected" onclick="toggleLineDropdown()">
                <span>Current: Line ${displayNum} (${lineType})</span>
                <span style="margin-left:auto;color:#4ecca3;">▼</span>
            </div>
            <div class="line-dropdown-options" id="lineDropdownOptions"></div>
        </div>
    </span>
    <span style="margin-left:20px; color:#666; font-size:11px;">Click any shift cell to edit</span>
</div>

<div class="tabs no-print">
    <button class="tab-btn active" onclick="showTab('yearview', this)">Year Overview</button>
    <button class="tab-btn" onclick="showTab('summary', this)">Summary</button>
    <button class="tab-btn" onclick="showTab('schedule', this)">Schedule</button>
</div>

<!-- SCHEDULE TAB -->
<div id="schedule" class="tab-content">
    <div class="tab-header no-print"><button onclick="printTab('schedule')">Print Schedule</button></div>
    <div class="title">${bidYear}/${bidYear + 1} LINE ${displayNum}${lineType ? ' (' + lineType + ')' : ''} - Daily Schedule</div>
    <table class="schedule-table">
        <tr><th>Date</th><th>Day</th><th>Shift</th><th>Holiday</th></tr>
`;
        // Add schedule rows
        sortedDates.forEach(dateStr => {
            const dayData = calData.days[dateStr];
            const dateObj = new Date(dateStr.replace(/-/g, '/'));
            const dayOfWeek = dayNames[dateObj.getDay()];
            const shift = dayData.s || '--';
            const cellClass = shift === '--' ? 'off' : 'work';

            let holidayName = '';
            const holidayAbbrev = holidaysObj[dateStr];
            if (holidayAbbrev && patternMap[holidayAbbrev]) {
                holidayName = patternMap[holidayAbbrev].name || holidayAbbrev;
            }

            const formattedDate = dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
            const holidayClass = holidayName ? 'holiday' : '';

            html += `<tr><td>${formattedDate}</td><td>${dayOfWeek}</td><td class="${cellClass} sched-shift" data-date="${dateStr}">${shift}</td><td class="${holidayClass}">${holidayName}</td></tr>\n`;
        });

        html += `</table>
</div>

<!-- SUMMARY TAB -->
<div id="summary" class="tab-content">
    <div class="tab-header no-print"><button onclick="printTab('summary')">Print Summary</button></div>
    <div class="title">${bidYear}/${bidYear + 1} LINE ${displayNum}${lineType ? ' (' + lineType + ')' : ''} - Summary</div>
    <div class="summary-section">
        <h3>Line Information</h3>
        <table class="summary-table">
            <tr><td class="label">Line Number</td><td contenteditable="true">${displayNum}</td></tr>
            <tr><td class="label">Line Type</td><td contenteditable="true">${lineType}</td></tr>
            <tr><td class="label">Bid Year</td><td>${bidYear}-${bidYear + 1}</td></tr>
        </table>

        <h3>Statistics</h3>
        <table class="summary-table">
            <tr><td class="label">Work Days</td><td id="sumWorkDays">${workDays}</td></tr>
            <tr><td class="label">Off Days</td><td id="sumOffDays">${offDays}</td></tr>
            <tr><td class="label">Holidays Off</td><td id="sumHolOff" data-total="${getHolidayTotal()}">${holidaysOff} of ${getHolidayTotal()}</td></tr>
        </table>

        <h3>12-Day Pattern</h3>
        <table class="pattern-table">
            <tr>`;
        for (let i = 1; i <= 12; i++) {
            html += `<td class="header">Day ${i}</td>`;
        }
        html += `</tr><tr>`;
        lineData.days.forEach(shift => {
            const cellClass = shift === '--' ? 'off' : 'work';
            html += `<td class="${cellClass}" contenteditable="true">${shift}</td>`;
        });
        html += `</tr></table>

        <h3>Holiday Schedule</h3>
        <table class="summary-table">
            <tr><td class="label" style="width:200px;">Holiday</td><td style="width:150px;">Date</td><td>Status</td></tr>`;

        Object.keys(patternMap).forEach(abbrev => {
            const h = patternMap[abbrev];
            if (h && h.date) {
                const dayData = calData.days[h.date];
                const isOff = dayData && dayData.s === '--';
                const statusClass = isOff ? 'off' : 'work';
                html += `<tr><td>${h.name || abbrev}</td><td>${h.fullDate || h.date}</td><td class="${statusClass}" data-hdate="${h.date}">${isOff ? 'OFF' : 'WORK'}</td></tr>`;
            }
        });

        html += `</table>
    </div>
</div>

<!-- YEAR OVERVIEW TAB -->
<div id="yearview" class="tab-content active">
    <div class="tab-header no-print">
        <button onclick="printYearOverview()">Print Year Overview</button>
        <button id="colorToggleBtn" onclick="toggleColorScheme()" style="margin-left:15px; background:#666;">🎨 Subtle Colors</button>
        <button id="myLifeBtn" onclick="addMyLifeDays()" style="margin-left:15px; background:#db2777;" ${myLifeCount ? '' : 'disabled title="No Build My Life dates in this bid year. Add them in Build My Life on the bid page first."'}>&#9829; Add My Life Dates (${myLifeCount})</button>
    </div>
    <div class="instructions no-print">
        <b>Edit cells:</b> Click any cell to type, or drag from palettes. Shifts prompt for Regular/SWAP/OT/DT.
        <b>Receive shift:</b> Load a comparison line (orange), then drag THEIR shift to YOUR cell = auto-swap.
        <b>Give shift:</b> Click "Give Shift Mode" button, double-click YOUR cell (red border), click THEIR cell = you give it up.
        <b>UNDO/REDO/RESET</b> for changes. <b>SAVE</b> (or Ctrl+S) downloads your plan; <b>OPEN</b> loads it again.
        <br><b style="color:#e74c3c;">TIP - Quick Apply:</b> <b>Click</b> any shift/time-off in the palette below to select it, then <b>click</b> cells to apply repeatedly. <b>Shift+Click</b> for range fill!
    </div>
    <div id="quickApplyBar" class="no-print" style="display:none; background:#ffe4e1; border:2px solid #e74c3c; border-radius:6px; padding:10px 15px; margin:5px 0; font-size:12px;">
        <b style="color:#c0392b;">QUICK APPLY MODE:</b> <span id="quickApplyName" style="background:#ff69b4; padding:2px 8px; border-radius:4px; font-weight:bold;"></span> selected.
        <b>Click</b> cell to apply. <b>Shift+Click</b> for range. <b>ESC</b> to exit.
    </div>
    <div class="no-print" style="background:#fff3cd; border:1px solid #ffc107; border-radius:6px; padding:8px 12px; margin:5px 0; font-size:11px;">
        <b>SAVE REMINDER:</b> Click <b>💾 SAVE</b> (or Ctrl+S) to save your plan file to your <b>Downloads</b> folder. Use <b>📂 OPEN</b> to load it again later.
        <span style="color:#c0392b;"><b>VDI Users:</b></span> Downloads folder is cleared when you sign out!
        After saving, <b>move the file to your Desktop</b> or a network drive to keep it permanently.
    </div>
    <div class="drag-palette no-print">
        <span style="font-weight:bold; margin-right:5px;">Time Off:</span>
        <div class="drag-item vac" draggable="true" data-value="VAC" data-type="timeoff">VAC</div>
        <div class="drag-item hol" draggable="true" data-value="HOL" data-type="timeoff">HOL</div>
        <div class="drag-item ppt" draggable="true" data-value="PPT" data-type="timeoff">PPT</div>
        <div class="drag-item ptd" draggable="true" data-value="PTD" data-type="timeoff" title="Paid Trade Day">PTD</div>
        <div class="drag-item off" draggable="true" data-value="--" data-type="timeoff">OFF</div>
        <div class="drag-item swapoff" draggable="true" data-value="SW-OFF" data-type="timeoff">SWAP OFF</div>
        <div class="drag-item compoff" draggable="true" data-value="COMP-OFF" data-type="timeoff">COMP OFF</div>
        <div class="drag-item compwork" draggable="true" data-value="COMP-WK" data-type="compwork">COMP WK</div>
        <span style="margin-left:10px; border-left:2px solid #999; padding-left:10px; font-weight:bold;">Special:</span>
        <div class="drag-item special" draggable="true" data-value="SPEC" data-type="special">SPEC</div>
        <div class="drag-item training" draggable="true" data-value="TRN" data-type="special">TRN</div>
    </div>
${shiftPaletteHTML}    <div class="drag-palette no-print" style="background:#e8e8e8;">
        <button onclick="undoChange()" class="edit-btn" title="Undo">↩ UNDO <span id="undoCount" style="background:rgba(255,255,255,0.3); padding:1px 5px; border-radius:10px; font-size:9px;">0</span></button>
        <button onclick="undoAll()" class="edit-btn" title="Undo All Changes" style="background:#c0392b;">↩↩ UNDO ALL</button>
        <button onclick="redoChange()" class="edit-btn" title="Redo">↪ REDO <span id="redoCount" style="background:rgba(255,255,255,0.3); padding:1px 5px; border-radius:10px; font-size:9px;">0</span></button>
        <button onclick="resetToOriginal()" class="edit-btn reset-btn" title="Reset to Original">🔄 RESET</button>
        <button id="swapModeBtn" onclick="toggleSwapMode()" class="edit-btn" style="background:#9b59b6; margin-left:10px;" title="Switch to Give Shift mode to give your shifts to comparison line">🔄 Give Shift Mode</button>
        <span id="modeStatus" style="display:inline-block; margin-left:10px; padding:5px 12px; border-radius:4px; color:#fff; font-size:11px; background:#3498db;"><b>EDIT MODE</b> - Click cells to type</span>
        <span style="margin-left:20px; border-left:2px solid #999; padding-left:15px; display:flex; align-items:center; gap:8px;">
            <b>Add Partner:</b>
            <div class="line-dropdown" id="partnerDropdown" style="min-width:320px;">
                <div class="line-dropdown-selected" onclick="togglePartnerDropdown()">
                    <span id="partnerDropdownText">-- Select a line --</span>
                    <span style="margin-left:auto;color:#4ecca3;">▼</span>
                </div>
                <div class="line-dropdown-options" id="partnerDropdownOptions"></div>
                <input type="hidden" id="compareLineSelect" value="">
            </div>
            <button onclick="addSwapPartner()" class="edit-btn" style="background:#9b59b6;">+ Add</button>
            <button onclick="clearAllPartners()" class="edit-btn" style="background:#e74c3c;">Clear All</button>
        </span>
    </div>
    <div id="partnersPanel" class="no-print" style="display:none; background:#1a1a2e; border:2px solid #9b59b6; border-radius:8px; padding:10px 15px; margin:5px 0;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <b style="color:#9b59b6;">📊 Swap Partners Balance</b>
            <span>
                <button id="autoSwapBtn" onclick="openAutoSwap()" disabled style="background:#7c3aed; color:#fff; font-weight:bold; border:none; border-radius:5px; padding:4px 12px; cursor:pointer; opacity:0.45;">⚡ Auto-Swap</button>
                <button id="partnerCopyBtn" onclick="savePartnerCopy()" disabled style="background:#0e7490; color:#fff; font-weight:bold; border:none; border-radius:5px; padding:4px 12px; cursor:pointer; opacity:0.45;">📤 Partner's copy</button>
                <span id="totalBalance" style="font-size:12px; color:#888; margin-left:8px;"></span>
            </span>
        </div>
        <div id="partnersList" style="display:flex; flex-wrap:wrap; gap:8px;"></div>
    </div>
    <div id="comparePreview" class="no-print" style="display:none; background:#fff3cd; border:1px solid #ffc107; border-radius:6px; padding:8px 12px; margin:5px 0; font-size:11px;">
        <span id="comparePreviewText"></span>
    </div>
    <div class="title">${bidYear}/${bidYear + 1} LINE NUMBER ${displayNum}${lineType ? '-' + lineType : ''}</div>
    <table class="year-table">
`;
        // Header row with day numbers 1-31
        html += '<tr><td class="month-label"></td>';
        for (let d = 1; d <= 31; d++) {
            html += '<td class="day-num">' + d + '</td>';
        }
        html += '<td class="month-label"></td></tr>\n';

        // Build each month
        monthOrder.forEach(monthIdx => {
            const year = monthIdx >= 3 ? bidYear : bidYear + 1;
            const daysInMonth = new Date(year, monthIdx + 1, 0).getDate();
            const monthAbbrev = monthNames[monthIdx];

            // Day of week row
            html += '<tr><td class="month-label"></td>';
            for (let d = 1; d <= 31; d++) {
                if (d <= daysInMonth) {
                    const date = new Date(year, monthIdx, d);
                    html += '<td class="dow">' + dayAbbrevs[date.getDay()] + '</td>';
                } else {
                    html += '<td style="background:#ccc;"></td>';
                }
            }
            html += '<td class="month-label"></td></tr>\n';

            // Shift codes row
            html += '<tr><td class="month-label">' + monthAbbrev + '</td>';
            for (let d = 1; d <= 31; d++) {
                if (d <= daysInMonth) {
                    const dateStr = year + '-' + (monthIdx + 1) + '-' + d;
                    const dayData = calData.days[dateStr];
                    const isLYB = !!(dayData && dayData.b === 2);
                    const shift = isLYB ? 'LYB' : (dayData ? dayData.s : '--');
                    const cellClass = isLYB ? 'lyb' : (shift === '--' ? 'off' : 'work');
                    const isHoliday = holidaysObj[dateStr] ? ' holiday-cell' : '';
                    html += '<td class="shift-cell ' + cellClass + isHoliday + '" contenteditable="true" draggable="true" data-date="' + dateStr + '">' + shift + '</td>';
                } else {
                    html += '<td style="background:#ccc;"></td>';
                }
            }
            html += '<td class="month-label">' + monthAbbrev + '</td></tr>\n';

            // Partner rows: up to 3 swap partners show at once (hidden until a partner is added)
            for (var slot = 0; slot < 3; slot++) {
                html += '<tr class="compare-row" data-slot="' + slot + '" data-month="' + monthIdx + '" data-year="' + year + '"><td class="month-label">CMP</td>';
                for (var d = 1; d <= 31; d++) {
                    if (d <= daysInMonth) {
                        var dateStr = year + '-' + (monthIdx + 1) + '-' + d;
                        html += '<td class="compare-cell" data-date="' + dateStr + '">--</td>';
                    } else {
                        html += '<td style="background:#ccc;"></td>';
                    }
                }
                html += '<td class="month-label">CMP</td></tr>\n';
            }
        });

        // Footer row
        html += '<tr><td class="month-label"></td>';
        for (var d2 = 1; d2 <= 31; d2++) {
            html += '<td class="day-num">' + d2 + '</td>';
        }
        html += '<td class="month-label"></td></tr>\n';

        html += `</table>
</div>

<script>
// ---- Build My Life days (brought in from the bid page when this editor was opened) ----
var MY_LIFE = ${myLifeJSON};
var MY_LIFE_OFF = ['--', '', 'OFF', 'VAC', 'HOL', 'PPT', 'PTD', 'SW-OFF', 'SWAP-OFF', 'COMP-OFF'];
var myLifeConflicts = [];

function myLifeNice(dateStr) {
    var p = dateStr.split('-').map(Number);
    var d = new Date(p[0], p[1] - 1, p[2]);
    return ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][d.getDay()] + ' ' + ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getMonth()] + ' ' + d.getDate() + ', ' + d.getFullYear();
}

function myLifeEsc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function addMyLifeDays() {
    var keys = Object.keys(MY_LIFE);
    if (!keys.length) return;
    saveToUndo();
    var cells = document.querySelectorAll('.shift-cell[data-date]');
    var offCount = 0;
    myLifeConflicts = [];
    for (var i = 0; i < cells.length; i++) {
        var c = cells[i], k = c.getAttribute('data-date'), m = MY_LIFE[k];
        if (!m) continue;
        c.classList.add('mylife');
        c.classList.toggle('mylife-prefer', m.p === 'prefer');
        var val = c.textContent.trim().toUpperCase();
        if (MY_LIFE_OFF.indexOf(val) !== -1) offCount++;
        else myLifeConflicts.push({ cell: c, date: k, label: m.l, p: m.p, shift: val });
    }
    showMyLifePanel(offCount);
}

function showMyLifePanel(offCount) {
    var panel = document.getElementById('myLifePanel');
    if (!panel) {
        panel = document.createElement('div');
        panel.id = 'myLifePanel';
        document.body.appendChild(panel);
    }
    var total = offCount + myLifeConflicts.length;
    var html = '<h3>&#9829; My Life dates added</h3>' +
        '<div class="row"><b>' + total + '</b> My Life ' + (total === 1 ? 'day' : 'days') + ' this bid year: ' +
        '<b style="color:#16a34a;">' + offCount + ' already off</b>, ' +
        '<b style="color:#dc2626;">' + myLifeConflicts.length + ' on work days</b>.</div>' +
        '<div class="row" style="font-size:12px; color:#666;">Each My Life day now has a <span style="color:#e91e63;">&#9829;</span> (light pink = Prefer Off). Point at a day to see what it is. UNDO removes them.</div>';
    if (myLifeConflicts.length) {
        html += '<table><tr><th>Date</th><th>What</th><th>Shift</th></tr>';
        myLifeConflicts.forEach(function (x) {
            html += '<tr><td>' + myLifeNice(x.date) + '</td><td>' + myLifeEsc(x.label) + (x.p === 'prefer' ? ' <i style="color:#999;">(prefer)</i>' : '') + '</td><td>' + myLifeEsc(x.shift) + '</td></tr>';
        });
        html += '</table>' +
            '<div class="row"><b>Fill these work days with:</b> ' +
            '<select id="myLifeFillCode"><option value="VAC">VAC</option><option value="PPT">PPT</option><option value="PTD">PTD</option><option value="HOL">HOL</option><option value="OFF">OFF</option><option value="SW-OFF">SWAP OFF</option><option value="COMP-OFF">COMP OFF</option></select> ' +
            '<select id="myLifeFillWhich"><option value="all">all of them</option><option value="must">Must Have Off only</option></select></div>' +
            '<div class="row"><button onclick="fillMyLifeConflicts()" style="background:#db2777; color:#fff;">Fill work days</button> ' +
            '<button onclick="closeMyLifePanel()" style="background:#e5e7eb;">Just mark them</button></div>';
    } else {
        html += '<div class="row"><button onclick="closeMyLifePanel()" style="background:#db2777; color:#fff;">OK</button></div>';
    }
    panel.innerHTML = html;
    panel.style.display = 'block';
}

function fillMyLifeConflicts() {
    var code = document.getElementById('myLifeFillCode').value;
    var which = document.getElementById('myLifeFillWhich').value;
    saveToUndo();
    var n = 0;
    myLifeConflicts.forEach(function (x) {
        if (which === 'must' && x.p !== 'must') return;
        x.cell.textContent = code;
        updateCellColor(x.cell);
        n++;
    });
    closeMyLifePanel();
    alert(n + ' work ' + (n === 1 ? 'day' : 'days') + ' filled with ' + code + '. Use UNDO to take it back.');
}

function closeMyLifePanel() {
    var panel = document.getElementById('myLifePanel');
    if (panel) panel.style.display = 'none';
}

// Hover a heart day to see what it is
document.addEventListener('mouseover', function (e) {
    var c = e.target.closest ? e.target.closest('.shift-cell[data-date]') : null;
    if (!c) return;
    var m = MY_LIFE[c.getAttribute('data-date')];
    if (c.classList.contains('mylife') && m) {
        c.title = String.fromCharCode(9829) + ' ' + m.l + (m.p === 'prefer' ? ' (Prefer Off)' : ' (Must Have Off)');
    } else if (c.title && c.title.charCodeAt(0) === 9829) {
        c.title = '';
    }
});

// Undo/Redo history
var undoStack = [];
var redoStack = [];
var originalState = null;

// Save original state on page load
window.addEventListener('DOMContentLoaded', function() {
    originalState = captureState();
});

// A saved state = every day on YOUR line + every swap recorded with each partner.
// Undo/Redo/Reset restore both, so partner rows and the balance always match.
function captureState() {
    var cells = document.querySelectorAll('.shift-cell');
    var result = [];
    for (var i = 0; i < cells.length; i++) {
        result.push({
            text: cells[i].textContent,
            classes: cells[i].className.replace(/\\b(swap-selected|drag-over)\\b/g, '').replace(/\\s+/g, ' ').trim()
        });
    }
    var swaps = {}, edits = {}, shows = {};
    for (var p = 0; p < swapPartners.length; p++) {
        swaps[swapPartners[p].lineKey] = JSON.parse(JSON.stringify(swapPartners[p].swaps || {}));
        edits[swapPartners[p].lineKey] = JSON.parse(JSON.stringify(swapPartners[p].edits || {}));
        shows[swapPartners[p].lineKey] = swapPartners[p].show !== false;
    }
    return { cells: result, swaps: swaps, edits: edits, shows: shows, crossSwaps: JSON.parse(JSON.stringify(crossSwaps)), active: activePartner ? activePartner.lineKey : null };
}

function restoreState(state) {
    var cellStates = state && state.cells ? state.cells : state;
    var cells = document.querySelectorAll('.shift-cell');
    for (var i = 0; i < cells.length; i++) {
        if (cellStates && cellStates[i]) {
            cells[i].textContent = cellStates[i].text;
            cells[i].className = cellStates[i].classes;
        }
    }
    if (selectedMainCell) selectedMainCell = null;
    var saved = (state && state.swaps) || {};
    var savedE = (state && state.edits) || {};
    for (var ek in savedE) if (!saved[ek]) saved[ek] = {};
    // Bring back partners that were in the saved state (e.g. undoing an OPEN), keep any added since
    for (var key in saved) {
        var have = false;
        for (var q = 0; q < swapPartners.length; q++) if (swapPartners[q].lineKey === key) have = true;
        if (!have && typeof partnerFromKey === 'function') {
            var np = partnerFromKey(key, {});
            if (np) swapPartners.push(np);
        }
    }
    var savedEdits = (state && state.edits) || {};
    for (var p = 0; p < swapPartners.length; p++) {
        swapPartners[p].swaps = JSON.parse(JSON.stringify(saved[swapPartners[p].lineKey] || {}));
        swapPartners[p].edits = JSON.parse(JSON.stringify(savedEdits[swapPartners[p].lineKey] || {}));
    }
    var shows = (state && state.shows) || {};
    for (var sp = 0; sp < swapPartners.length; sp++) {
        if (shows[swapPartners[sp].lineKey] !== undefined) swapPartners[sp].show = shows[swapPartners[sp].lineKey];
    }
    crossSwaps = (state && state.crossSwaps ? JSON.parse(JSON.stringify(state.crossSwaps)) : [])
        .filter(function (x) { return partnerByKey(x.from) && partnerByKey(x.to); });
    if (state && state.active) {
        for (var a = 0; a < swapPartners.length; a++) if (swapPartners[a].lineKey === state.active) activePartner = swapPartners[a];
    }
    if (activePartner && swapPartners.indexOf(activePartner) === -1) activePartner = null;
    if (!activePartner && swapPartners.length) activePartner = shownPartners()[0] || swapPartners[0];
    refreshPartnerViews();
}

function saveToUndo() {
    undoStack.push(captureState());
    redoStack = [];
    if (undoStack.length > 50) undoStack.shift();
    updateUndoRedoCounts();
}

function updateUndoRedoCounts() {
    var undoEl = document.getElementById('undoCount');
    var redoEl = document.getElementById('redoCount');
    if (undoEl) undoEl.textContent = undoStack.length;
    if (redoEl) redoEl.textContent = redoStack.length;
}

function undoChange() {
    if (undoStack.length > 0) {
        redoStack.push(captureState());
        var prevState = undoStack.pop();
        restoreState(prevState);
        updateUndoRedoCounts();
    } else {
        alert('Nothing to undo');
    }
}

function redoChange() {
    if (redoStack.length > 0) {
        undoStack.push(captureState());
        var nextState = redoStack.pop();
        restoreState(nextState);
        updateUndoRedoCounts();
    } else {
        alert('Nothing to redo');
    }
}

function undoAll() {
    if (undoStack.length === 0) {
        alert('Nothing to undo');
        return;
    }
    // Save current state to redo
    redoStack.push(captureState());
    // Add all intermediate states to redo stack
    while (undoStack.length > 1) {
        redoStack.push(undoStack.pop());
    }
    // Restore the first state (oldest)
    var firstState = undoStack.pop();
    restoreState(firstState);
    updateUndoRedoCounts();
}

function resetToOriginal() {
    var confirmation = prompt('Type "yes" to reset all changes back to the original schedule:');
    if (confirmation && confirmation.toLowerCase().trim() === 'yes') {
        if (originalState) {
            saveToUndo();
            restoreState(originalState);
            alert('Schedule reset to original!');
        } else {
            alert('Original state not available. Refresh the page from the main app.');
        }
    } else if (confirmation !== null) {
        alert('Reset cancelled. You must type "yes" to confirm.');
    }
}

// Summary and Schedule tabs are rebuilt from the Year Overview, so they show your edits and swaps
function syncSideTabs() {
    var offLike = ['--', '', 'OFF', 'VAC', 'HOL', 'PPT', 'PTD', 'SW-OFF', 'SWAP-OFF', 'COMP-OFF'];
    var byDate = {};
    var cells = document.querySelectorAll('#yearview .shift-cell[data-date]');
    var work = 0;
    for (var i = 0; i < cells.length; i++) {
        var t = cells[i].textContent.trim();
        byDate[cells[i].getAttribute('data-date')] = t;
        if (offLike.indexOf(t.toUpperCase()) === -1) work++;
    }
    var w = document.getElementById('sumWorkDays'), o = document.getElementById('sumOffDays'), h = document.getElementById('sumHolOff');
    if (w) w.textContent = work;
    if (o) o.textContent = cells.length - work;
    var holOff = 0, hols = document.querySelectorAll('[data-hdate]');
    for (var k = 0; k < hols.length; k++) {
        var v = byDate[hols[k].getAttribute('data-hdate')];
        var isOff = v === undefined ? hols[k].textContent.trim() === 'OFF' : offLike.indexOf(String(v).toUpperCase()) !== -1;
        if (isOff) holOff++;
        hols[k].textContent = isOff ? 'OFF' : 'WORK';
        hols[k].className = isOff ? 'off' : 'work';
    }
    if (h) h.textContent = holOff + ' of ' + (h.getAttribute('data-total') || hols.length);
    var sched = document.querySelectorAll('.sched-shift[data-date]');
    for (var m = 0; m < sched.length; m++) {
        var sv = byDate[sched[m].getAttribute('data-date')];
        if (sv === undefined) continue;
        sched[m].textContent = sv;
        var off = offLike.indexOf(sv.toUpperCase()) !== -1;
        sched[m].classList.toggle('off', off);
        sched[m].classList.toggle('work', !off);
    }
}

function showTab(tabId, btn) {
    if (tabId === 'summary' || tabId === 'schedule') syncSideTabs();
    var tabs = document.querySelectorAll('.tab-content');
    for (var i = 0; i < tabs.length; i++) { tabs[i].classList.remove('active'); }
    var btns = document.querySelectorAll('.tab-btn');
    for (var j = 0; j < btns.length; j++) { btns[j].classList.remove('active'); }
    document.getElementById(tabId).classList.add('active');
    if (btn) {
        btn.classList.add('active');
    } else if (event && event.target) {
        event.target.classList.add('active');
    }
}

function printTab(tabId) {
    syncSideTabs();
    // Mark the tab to print
    var tabs = document.querySelectorAll('.tab-content');
    for (var i = 0; i < tabs.length; i++) { tabs[i].classList.remove('print-this'); }
    document.getElementById(tabId).classList.add('print-this');

    // Set portrait mode for summary tab
    if (tabId === 'summary') {
        document.body.classList.add('print-summary');
    }

    window.print();

    // Clean up after printing
    setTimeout(function() {
        document.getElementById(tabId).classList.remove('print-this');
        document.body.classList.remove('print-summary');
    }, 500);
}

function toggleColorScheme() {
    var body = document.body;
    var btn = document.getElementById('colorToggleBtn');
    if (body.classList.contains('subtle-colors')) {
        body.classList.remove('subtle-colors');
        btn.textContent = '🎨 Subtle Colors';
        btn.style.background = '#666';
    } else {
        body.classList.add('subtle-colors');
        btn.textContent = '🎨 Vibrant Colors';
        btn.style.background = '#28a745';
    }
}

function printYearOverview() {
    // Check if html2pdf is available
    if (typeof html2pdf === 'undefined') {
        // Fallback to standard print
        var table = document.querySelector('.year-table');
        if (table) {
            var rows = table.getElementsByTagName('tr');
            for (var i = 0; i < rows.length; i++) {
                rows[i].style.height = '34px';
            }
        }
        document.body.classList.add('print-letter');
        document.getElementById('yearview').classList.add('print-this');
        window.print();
        setTimeout(function() {
            document.getElementById('yearview').classList.remove('print-this');
            document.body.classList.remove('print-letter');
            if (table) {
                var rows = table.getElementsByTagName('tr');
                for (var i = 0; i < rows.length; i++) { rows[i].style.height = ''; }
            }
        }, 1000);
        return;
    }

    // PDF Generation - Letter landscape (11" x 8.5")
    var title = document.querySelector('.title');
    var titleText = title ? title.textContent : 'Year Overview';
    var pageWidth = 11;
    var pageHeight = 8.5;
    var marginV = 0.15;  // vertical (top/bottom)
    var marginH = 0.25;  // horizontal (left/right)

    var yearview = document.getElementById('yearview');
    var table = yearview.querySelector('.year-table');
    if (!table) { alert('No table found'); return; }

    var btn = document.querySelector('button[onclick="printYearOverview()"]');
    if (btn) { btn.textContent = 'Generating PDF...'; btn.disabled = true; }

    // Create PDF content - calculate dimensions to fill the page
    // Use 96 DPI base, content will be scaled to fit page
    // Reduce slightly to ensure single page
    var contentWidth = (pageWidth - marginH * 2 - 0.2) * 96;  // usable width in pixels at 96 DPI
    var contentHeight = (pageHeight - marginV * 2 - 0.2) * 96;  // usable height in pixels at 96 DPI
    var titleHeight = 25;  // reserve for title
    var tableHeight = contentHeight - titleHeight;

    var wrapper = document.createElement('div');
    wrapper.style.cssText = 'background:white; width:' + contentWidth + 'px; height:' + contentHeight + 'px; padding:0; box-sizing:border-box; overflow:hidden;';

    var titleEl = document.createElement('h3');
    titleEl.textContent = titleText;
    titleEl.style.cssText = 'text-align:center; margin:0; padding:5px 0; font-size:18px; color:black; height:' + titleHeight + 'px; box-sizing:border-box;';
    wrapper.appendChild(titleEl);

    var tableClone = table.cloneNode(true);
    var rowCount = tableClone.rows.length || 25;
    var rowHeightPx = Math.floor(tableHeight / rowCount);

    tableClone.style.cssText = 'width:100%; height:' + tableHeight + 'px; border-collapse:collapse; table-layout:fixed;';

    var rows = tableClone.getElementsByTagName('tr');
    for (var i = 0; i < rows.length; i++) {
        rows[i].style.height = rowHeightPx + 'px';
        var cells = rows[i].querySelectorAll('td, th');
        for (var j = 0; j < cells.length; j++) {
            var cell = cells[j];
            var origCell = table.rows[i] && table.rows[i].cells[j];
            if (origCell) {
                var computed = window.getComputedStyle(origCell);
                cell.style.cssText = 'border:1px solid #333; text-align:center; vertical-align:middle; font-size:11px; padding:1px; height:' + rowHeightPx + 'px; background:' + computed.backgroundColor + '; color:' + computed.color + ';';
            }
        }
    }

    wrapper.appendChild(tableClone);
    document.body.appendChild(wrapper);

    var opt = {
        margin: [0.15, 0.25, 0.15, 0.25],  // top, right, bottom, left - more on sides
        filename: titleText.replace(/[^a-zA-Z0-9]/g, '_') + '.pdf',
        image: { type: 'jpeg', quality: 0.98 },
        html2canvas: { scale: 2, useCORS: true, backgroundColor: '#ffffff' },
        jsPDF: { orientation: 'landscape', unit: 'in', format: 'letter' }
    };

    html2pdf().set(opt).from(wrapper).toPdf().get('pdf').then(function(pdf) {
        document.body.removeChild(wrapper);
        if (btn) { btn.textContent = 'Print Year Overview'; btn.disabled = false; }
        window.open(pdf.output('bloburl'), '_blank');
    }).catch(function(err) {
        document.body.removeChild(wrapper);
        if (btn) { btn.textContent = 'Print Year Overview'; btn.disabled = false; }
        alert('PDF failed: ' + err.message + '. Try refreshing the page.');
    });
}

function downloadAsHTML() {
    var content = document.documentElement.outerHTML;
    var blob = new Blob([content], {type: 'text/html'});
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'Line_${displayNum}_${bidYear}.html';
    a.click();
}

// Helper to update cell color based on content
function updateCellColor(cell) {
    var val = cell.textContent.trim().toUpperCase();
    cell.classList.remove('work', 'off', 'vac', 'hol', 'ppt', 'ptd', 'lyb', 'special', 'training', 'swap', 'swapoff', 'compoff', 'compwork', 'ot', 'dt');
    if (val === '--' || val === '') {
        cell.classList.add('off');
    } else if (val === 'LYB') {
        cell.classList.add('lyb');
    } else if (val === 'VAC') {
        cell.classList.add('vac');
    } else if (val === 'HOL') {
        cell.classList.add('hol');
    } else if (val === 'PPT') {
        cell.classList.add('ppt');
    } else if (val === 'PTD') {
        cell.classList.add('ptd');
    } else if (val === 'SPEC' || val === 'SPECIAL' || val === 'C-SPEC') {
        cell.classList.add('special');
    } else if (val === 'TRN' || val === 'TRAINING' || val === 'C-TRN') {
        cell.classList.add('training');
    } else if (val === 'OT-SPEC' || val === 'OT-TRN') {
        cell.classList.add('ot');
    } else if (val === 'SW-OFF' || val === 'SWAP-OFF') {
        cell.classList.add('swapoff');
    } else if (val === 'COMP-OFF') {
        cell.classList.add('compoff');
    } else if (val === 'COMP-WK' || val === 'COMP-WORK' || val.startsWith('CW-')) {
        cell.classList.add('compwork');
    } else if (val.startsWith('SW-')) {
        cell.classList.add('swap');
    } else if (val.startsWith('OT-')) {
        cell.classList.add('ot');
    } else if (val.startsWith('PTD-')) {
        cell.classList.add('ptd');
    } else if (val.startsWith('DT-')) {
        cell.classList.add('dt');
    } else {
        cell.classList.add('work');
    }
}

// Dynamic coloring for all editable shift cells
var typingSnapshot = null;
var editableCells = document.querySelectorAll('[contenteditable="true"]');
for (var ec = 0; ec < editableCells.length; ec++) {
    (function(cell) {
        if (cell.classList.contains('work') || cell.classList.contains('off') || cell.classList.contains('shift-cell') || cell.closest('.pattern-table') || cell.closest('.schedule-table')) {
            cell.addEventListener('focus', function() {
                if (!this.dataset.editing) {
                    this.dataset.editing = 'true';
                    this.dataset.originalValue = this.textContent;
                    typingSnapshot = captureState();
                }
            });

            cell.addEventListener('input', function() {
                updateCellColor(this);
            });

            cell.addEventListener('blur', function() {
                var val = this.textContent.trim();
                if (val === '') {
                    this.textContent = '--';
                }
                updateCellColor(this);
                if (this.dataset.editing && this.dataset.originalValue !== this.textContent && typingSnapshot) {
                    // Save the state from BEFORE the typing so one Undo puts the old value back
                    undoStack.push(typingSnapshot);
                    redoStack = [];
                    if (undoStack.length > 50) undoStack.shift();
                    updateUndoRedoCounts();
                }
                typingSnapshot = null;
                delete this.dataset.editing;
                delete this.dataset.originalValue;
            });
        }
    })(editableCells[ec]);
}

// Desk list for COMP WORK popup
var ALL_DESKS = ${JSON.stringify(allDesksList)};

// Show desk selection popup for COMP WORK
function showDeskPopup(targetCell, onPick) {
    // Create popup overlay
    var overlay = document.createElement('div');
    overlay.id = 'deskPopupOverlay';
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.7);z-index:9999;display:flex;align-items:center;justify-content:center;';

    var deskButtons = '';
    for (var i = 0; i < ALL_DESKS.length; i++) {
        var desk = ALL_DESKS[i];
        deskButtons += '<button class="desk-btn" data-desk="' + desk + '" style="margin:3px;padding:8px 12px;font-weight:bold;cursor:pointer;background:#4ecca3;border:none;border-radius:4px;">' + desk + '</button>';
    }

    overlay.innerHTML = '<div style="background:#1a1a2e;padding:20px;border-radius:10px;max-width:600px;max-height:80vh;overflow:auto;border:2px solid #4ecca3;">' +
        '<h3 style="color:#4ecca3;margin:0 0 15px 0;text-align:center;">Select Desk for COMP WORK</h3>' +
        '<div style="display:flex;flex-wrap:wrap;justify-content:center;">' + deskButtons + '</div>' +
        '<div style="text-align:center;margin-top:15px;"><button id="cancelDeskPopup" style="padding:8px 20px;background:#e94560;color:white;border:none;border-radius:4px;cursor:pointer;">Cancel</button></div>' +
        '</div>';

    document.body.appendChild(overlay);

    // Handle desk selection
    var deskBtns = overlay.querySelectorAll('.desk-btn');
    for (var j = 0; j < deskBtns.length; j++) {
        deskBtns[j].addEventListener('click', function() {
            var desk = this.getAttribute('data-desk');
            document.body.removeChild(overlay);
            if (onPick) { onPick('CW-' + desk); return; }
            saveToUndo();
            targetCell.textContent = 'CW-' + desk;
            updateCellColor(targetCell);
        });
    }

    // Handle cancel
    document.getElementById('cancelDeskPopup').addEventListener('click', function() {
        document.body.removeChild(overlay);
    });

    // Close on overlay click
    overlay.addEventListener('click', function(e) {
        if (e.target === overlay) {
            document.body.removeChild(overlay);
        }
    });
}

// Drag and drop functionality
var draggedValue = null;
var draggedType = null;
var draggedSourceCell = null;  // Track source cell for swap-off marking

// Click-to-swap functionality (alternative to drag for main-to-comparison swaps)
var selectedMainCell = null;
var swapMode = false;  // false = Edit Mode, true = Give Shift Mode

function toggleSwapMode() {
    swapMode = !swapMode;
    var btn = document.getElementById('swapModeBtn');
    var status = document.getElementById('modeStatus');
    var cells = document.querySelectorAll('.shift-cell');

    if (swapMode) {
        // Entering GIVE SHIFT mode
        btn.innerHTML = '✏️ Back to Edit';
        btn.style.background = '#27ae60';
        status.innerHTML = '<b>GIVE SHIFT MODE</b> - Double-click YOUR cell, then click THEIR cell';
        status.style.background = '#e74c3c';
        status.style.display = 'inline-block';
        for (var i = 0; i < cells.length; i++) {
            cells[i].setAttribute('contenteditable', 'false');
            cells[i].style.cursor = 'pointer';
        }
    } else {
        // Back to EDIT mode
        btn.innerHTML = '🔄 Give Shift Mode';
        btn.style.background = '#9b59b6';
        status.innerHTML = '<b>EDIT MODE</b> - Click cells to type';
        status.style.background = '#3498db';
        status.style.display = 'inline-block';
        for (var i = 0; i < cells.length; i++) {
            cells[i].setAttribute('contenteditable', 'true');
            cells[i].style.cursor = 'text';
        }
        // Deselect any selected cell
        if (selectedMainCell) {
            selectedMainCell.classList.remove('swap-selected');
            selectedMainCell = null;
        }
    }
}

function selectMainCellForSwap(cell) {
    // Only works in swap mode
    if (!swapMode) return;

    // Deselect any previously selected cell
    if (selectedMainCell) {
        selectedMainCell.classList.remove('swap-selected');
    }

    // If clicking same cell, just deselect
    if (selectedMainCell === cell) {
        selectedMainCell = null;
        return;
    }

    // Select this cell
    var cellText = cell.textContent.trim();
    if (cellText && cellText !== '--' && cellText !== 'SW-OFF') {
        selectedMainCell = cell;
        cell.classList.add('swap-selected');
    }
}

function swapToComparisonCell(compareCell) {
    if (!selectedMainCell) return;
    var mainCell = selectedMainCell;
    mainCell.classList.remove('swap-selected');
    selectedMainCell = null;
    giveShiftToPartner(mainCell, compareCell);
}

var dragItems = document.querySelectorAll('.drag-item');
for (var di = 0; di < dragItems.length; di++) {
    dragItems[di].addEventListener('dragstart', function(e) {
        draggedValue = this.getAttribute('data-value');
        draggedType = this.getAttribute('data-type') || 'timeoff';
        draggedSourceCell = null;
        e.dataTransfer.effectAllowed = 'copy';
    });
    dragItems[di].addEventListener('click', function() {
        startQuickApply(this);
    });
}

// Quick Apply mode - minimal version
var quickApplyValue = null;
var quickApplyType = null;
var quickApplyElement = null;
var lastQuickApplyCell = null;

function startQuickApply(element) {
    var value = element.getAttribute('data-value');
    var type = element.getAttribute('data-type') || 'timeoff';

    // If same element, turn off
    if (quickApplyElement === element) {
        stopQuickApply();
        return;
    }

    // Turn off previous
    if (quickApplyElement) {
        quickApplyElement.style.outline = '';
        quickApplyElement.style.transform = '';
    }

    // Activate new
    quickApplyValue = value;
    quickApplyType = type;
    quickApplyElement = element;
    element.style.outline = '3px solid #e74c3c';
    element.style.transform = 'scale(1.05)';

    var bar = document.getElementById('quickApplyBar');
    var nameSpan = document.getElementById('quickApplyName');
    if (bar) {
        nameSpan.textContent = value;
        bar.style.display = 'block';
    }
}

function stopQuickApply() {
    if (quickApplyElement) {
        quickApplyElement.style.outline = '';
        quickApplyElement.style.transform = '';
    }
    quickApplyValue = null;
    quickApplyType = null;
    quickApplyElement = null;
    lastQuickApplyCell = null;
    var bar = document.getElementById('quickApplyBar');
    if (bar) bar.style.display = 'none';
}

// Ctrl+Z = UNDO, Ctrl+Y (or Ctrl+Shift+Z) = REDO, except while typing in a day
document.addEventListener('keydown', function(e) {
    if (!(e.ctrlKey || e.metaKey)) return;
    var a = document.activeElement;
    if (a && a.isContentEditable) return;   // let the browser undo your typing
    var k = (e.key || '').toLowerCase();
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); undoChange(); }
    else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redoChange(); }
});

// ESC to exit quick apply
document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' && quickApplyValue) {
        stopQuickApply();
    }
});

var shiftCells = document.querySelectorAll('.shift-cell');
for (var sc = 0; sc < shiftCells.length; sc++) {
    // Double-click to select cell for swap (single-click stays for editing)
    shiftCells[sc].addEventListener('dblclick', function(e) {
        e.preventDefault();
        selectMainCellForSwap(this);
    });

    // Mousedown - only interfere with contenteditable in swap mode
    shiftCells[sc].addEventListener('mousedown', function(e) {
        // In edit mode, let contenteditable work normally
        if (!swapMode) return;

        // In swap mode, cells are already not editable, nothing to do
    });

    // Make main cells draggable for swap planning
    shiftCells[sc].addEventListener('dragstart', function(e) {
        var cellText = this.textContent.trim();
        if (cellText && cellText !== '--' && cellText !== 'SW-OFF') {
            draggedValue = cellText;
            draggedType = 'mainshift';  // From main line
            draggedSourceCell = this;
            e.dataTransfer.effectAllowed = 'copy';
        } else {
            e.preventDefault();
        }
    });

    // Re-enable contenteditable after drag ends (only in edit mode)
    shiftCells[sc].addEventListener('dragend', function(e) {
        if (!swapMode) {
            this.setAttribute('contenteditable', 'true');
        }
        clearDragState();
    });

    shiftCells[sc].addEventListener('dragover', function(e) {
        e.preventDefault();
        this.classList.add('drag-over');
    });

    shiftCells[sc].addEventListener('dragleave', function(e) {
        this.classList.remove('drag-over');
    });

    shiftCells[sc].addEventListener('drop', function(e) {
        e.preventDefault();
        this.classList.remove('drag-over');
        var targetCell = this;
        if (!draggedValue) return;
        var value = draggedValue, type = draggedType, source = draggedSourceCell;
        clearDragState();

        if (type === 'swap') {
            // From the partner row: take their shift (or take back one you gave)
            receiveShiftFromPartner(source, targetCell);
            return;
        }
        if (type === 'mainshift' && source === targetCell) return;   // dropped on itself
        if (type === 'compwork') {
            showDeskPopup(targetCell);   // undo point is saved when a desk is picked
            return;
        }

        var newText = value;
        if (type === 'shift') {
            var shiftChoice = prompt('Is this shift a:\\n1 = Regular assignment\\n2 = SWAP with coworker\\n3 = OT (Overtime)\\n4 = DT (Double Time)\\n5 = PTD (Paid Trade Day)\\n\\nEnter 1, 2, 3, 4, or 5:');
            if (shiftChoice === null) return;   // Cancel = no change
            if (shiftChoice === '2') newText = 'SW-' + value;
            else if (shiftChoice === '3') newText = 'OT-' + value;
            else if (shiftChoice === '4') newText = 'DT-' + value;
            else if (shiftChoice === '5') newText = 'PTD-' + value;
        } else if (type === 'special') {
            var specChoice = prompt(value + ' - Is this:\\n1 = COMP time\\n2 = OT (Overtime)\\n\\nEnter 1 or 2:');
            if (specChoice === null) return;    // Cancel = no change
            if (specChoice === '1') newText = 'C-' + value;
            else if (specChoice === '2') newText = 'OT-' + value;
        }
        if (findSwapForMainDate(targetCell.getAttribute('data-date'))) {
            alert('This day is part of a swap. Undo the swap first (drag it back, or use UNDO).');
            return;
        }
        saveToUndo();
        targetCell.textContent = newText;
        updateCellColor(targetCell);
    });
}

// Comparison line functionality
var FIREBASE_URL = '${typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getFirebaseUrl() : 'https://bid2026-58308-default-rtdb.firebaseio.com'}';
var CURRENT_BID_YEAR = ${bidYear};
var CURRENT_LINE = '${displayNum}';
var comparisonLineData = null;
var swapPartners = [];
var activePartner = null;
var crossSwaps = [];   // trades between two partner lines: { from, to, date, shift }

// Seasonal desks data for proper shift transformation
var SEASONAL_DESKS = ${JSON.stringify(window.SEASONAL_DESKS || [])};

// Who would I work with? (private what-if, same math as the main page)
var CREW = (${crewLib.toString()})();
var CREW_BIDDERS = ${JSON.stringify(getLineToBidder()).replace(/</g, '\\u003c')};
var CREW_HOL = ${JSON.stringify(window.HOLIDAYS || {}).replace(/</g, '\\u003c')};
${whoWouldIWorkWith.toString()}

// Every line's real day-by-day shifts for this bid year (May changes + seasonal desks included)
var LINE_CAL = ${JSON.stringify((function () {
    const out = {};
    if (typeof ALL_LINES_CALENDAR === 'undefined' || !ALL_LINES_CALENDAR) return out;
    const start = new Date(bidYear, 3, 1), end = new Date(bidYear + 1, 2, 31);
    Object.keys(ALL_LINES_CALENDAR).forEach(function (k) {
        const cal = ALL_LINES_CALENDAR[k];
        if (!cal || !cal.days) return;
        const arr = [];
        for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
            const key = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
            arr.push(cal.days[key] ? cal.days[key].s : null);
        }
        out[k] = arr;
    });
    return out;
})()).replace(/</g, '\\u003c')};

// All lines data - populated from main app
var allLinesData = {};
(function() {
    var ANNUAL_BID = ${JSON.stringify((typeof ANNUAL_BID !== 'undefined' ? ANNUAL_BID : []).map(function(line) {
        return {
            lineNbr: line.lineNbr,
            lineDesc: line.lineDesc,
            displayNum: parseInt(line.lineNbr.split('-')[0]),
            days: line.days,
            patternSnippet: (line.days || []).slice(0, 6).join(' ')
        };
    }))};
    ANNUAL_BID.forEach(function(line) {
        allLinesData[line.lineNbr] = line;
    });
})();

// Toggle partner dropdown
function togglePartnerDropdown() {
    var options = document.getElementById('partnerDropdownOptions');
    options.classList.toggle('show');
}

// Note: Click handler for closing dropdowns is combined with the line dropdown handler below

// Select a partner line from dropdown
function selectPartnerLine(lineKey) {
    var hidden = document.getElementById('compareLineSelect');
    var displayText = document.getElementById('partnerDropdownText');
    var options = document.getElementById('partnerDropdownOptions');

    hidden.value = lineKey;
    var line = allLinesData[lineKey];
    if (line) {
        displayText.innerHTML = '<span style="color:#4ecca3;">Line ' + line.displayNum + ' (' + line.lineDesc + ')</span>';
    }
    options.classList.remove('show');
    previewComparisonLine();
}

// Clear partner selection
function clearPartnerSelection() {
    var hidden = document.getElementById('compareLineSelect');
    var displayText = document.getElementById('partnerDropdownText');
    var options = document.getElementById('partnerDropdownOptions');
    var preview = document.getElementById('comparePreview');

    hidden.value = '';
    displayText.textContent = '-- Select a line --';
    options.classList.remove('show');
    preview.style.display = 'none';
}

// Populate partner dropdown on page load
function loadAllLinesForDropdown() {
    var container = document.getElementById('partnerDropdownOptions');
    if (!container) return;

    // Separate SSOM and SOM lines
    var ssomLines = [];
    var somLines = [];

    Object.keys(allLinesData).forEach(function(lineKey) {
        var line = allLinesData[lineKey];
        if (line.lineDesc && line.lineDesc.toUpperCase().includes('SSOM')) {
            ssomLines.push(lineKey);
        } else {
            somLines.push(lineKey);
        }
    });

    // Sort each group by display number
    ssomLines.sort(function(a, b) { return allLinesData[a].displayNum - allLinesData[b].displayNum; });
    somLines.sort(function(a, b) { return allLinesData[a].displayNum - allLinesData[b].displayNum; });

    var html = '';

    // Clear option
    html += '<div class="line-dropdown-clear" onclick="clearPartnerSelection()">Clear Selection</div>';

    // Add SSOM header and lines
    if (ssomLines.length > 0) {
        html += '<div style="padding:6px 10px; color:#e94560; font-weight:bold; font-size:10px; border-bottom:1px solid #333;">SSOM Lines</div>';
        ssomLines.forEach(function(lineKey) {
            var line = allLinesData[lineKey];
            if (line.lineNbr === CURRENT_LINE) return; // Skip current line
            var days = line.days || [];
            html += '<div class="line-dropdown-option" onclick="selectPartnerLine(\\'' + lineKey + '\\')">';
            html += '<span class="line-name">Line ' + line.displayNum + ' (' + line.lineDesc + ')</span>';
            html += renderPatternPreviewHTML(days);
            html += '</div>';
        });
    }

    // Add SOM header and lines
    if (somLines.length > 0) {
        html += '<div style="padding:6px 10px; color:#4ecca3; font-weight:bold; font-size:10px; border-bottom:1px solid #333;">SOM Lines</div>';
        somLines.forEach(function(lineKey) {
            var line = allLinesData[lineKey];
            if (line.lineNbr === CURRENT_LINE) return; // Skip current line
            var days = line.days || [];
            html += '<div class="line-dropdown-option" onclick="selectPartnerLine(\\'' + lineKey + '\\')">';
            html += '<span class="line-name">Line ' + line.displayNum + ' (' + line.lineDesc + ')</span>';
            html += renderPatternPreviewHTML(days);
            html += '</div>';
        });
    }

    container.innerHTML = html;
}

// Show preview when line is selected
function previewComparisonLine() {
    var hidden = document.getElementById('compareLineSelect');
    var lineNum = hidden.value;
    var preview = document.getElementById('comparePreview');
    var previewText = document.getElementById('comparePreviewText');

    if (!lineNum) {
        preview.style.display = 'none';
        return;
    }

    var line = allLinesData[lineNum];
    if (line) {
        var info = '<b>Line ' + line.displayNum + '-' + line.lineDesc + '</b>';
        info += '<br><span style="color:#9b59b6; font-family:monospace; font-size:10px;">' + line.patternSnippet + '</span>';
        previewText.innerHTML = info;
        preview.style.display = 'block';
    } else {
        preview.style.display = 'none';
    }
}

function loadComparisonLine() {
    // Legacy function - redirects to addSwapPartner
    addSwapPartner();
}

function addSwapPartner() {
    var select = document.getElementById('compareLineSelect');
    var lineKey = select.value;
    if (!lineKey) {
        alert('Please select a line from the dropdown');
        return;
    }
    if (partnerByKey(lineKey)) {
        alert('This line is already added as a swap partner');
        return;
    }
    var lineInfo = allLinesData[lineKey];
    if (!lineInfo || !lineInfo.days || lineInfo.days.length === 0) {
        alert('Error loading line: No data for this line');
        return;
    }
    var showIt = shownPartners().length < PARTNER_ROWS;
    var partner = {
        lineKey: lineKey,
        displayLabel: lineInfo.displayNum + '-' + lineInfo.lineDesc,
        displayNum: lineInfo.displayNum,
        data: { days: lineInfo.days, lineKey: lineKey },
        swaps: {},      // partner date -> { dir: 'give'|'receive', mainDate, mainBefore, shift }
        edits: {},
        show: showIt
    };
    swapPartners.push(partner);
    setActivePartner(lineKey);
    select.value = '';
    document.getElementById('partnerDropdownText').textContent = '-- Select a line --';
    document.getElementById('comparePreview').style.display = 'none';
    if (!showIt) showPlanToast('L' + partner.displayNum + ' was added. 3 partner lines are already showing, so tick Show on its tab (and untick another) to see its row.');
}

function setActivePartner(lineKey) {
    var partner = partnerByKey(lineKey);
    if (!partner) return;
    activePartner = partner;
    comparisonLineData = partner.data;
    renderPartnerRows();
    updatePartnersPanel();
}

function togglePartnerShow(lineKey) {
    var p = partnerByKey(lineKey);
    if (!p) return;
    if (p.show !== false) p.show = false;
    else {
        if (shownPartners().length >= PARTNER_ROWS) { alert('Up to 3 partner lines can show at once. Untick Show on one of them first.'); updatePartnersPanel(); return; }
        p.show = true;
    }
    renderPartnerRows();
    updatePartnersPanel();
}

function removeSwapPartner(lineKey) {
    var p = partnerByKey(lineKey);
    if (!p) return;
    var nx = crossSwaps.filter(function (x) { return x.from === lineKey || x.to === lineKey; }).length;
    if (Object.keys(p.swaps || {}).length || Object.keys(p.edits || {}).length || nx) {
        if (!confirm('Remove L' + p.displayNum + '? Your swaps with this line stay on your schedule, but they will no longer be tracked or counted' +
            (nx ? ', its ' + nx + ' trade(s) with your other partner lines are undone' : '') + ', and any changes you made on their line are dropped.')) return;
    }
    swapPartners = swapPartners.filter(function (q) { return q.lineKey !== lineKey; });
    crossSwaps = crossSwaps.filter(function (x) { return x.from !== lineKey && x.to !== lineKey; });
    if (activePartner === p) activePartner = shownPartners()[0] || swapPartners[0] || null;
    if (!swapPartners.length) clearComparisonLine();
    else {
        if (activePartner) comparisonLineData = activePartner.data;
        renderPartnerRows();
    }
    updatePartnersPanel();
}

function updatePartnersPanel() {
    setTimeout(function () { if (typeof updateAutoSwapButton === 'function') updateAutoSwapButton(); }, 0);
    var panel = document.getElementById('partnersPanel');
    var list = document.getElementById('partnersList');
    var totalEl = document.getElementById('totalBalance');
    if (swapPartners.length === 0) {
        panel.style.display = 'none';
        return;
    }
    panel.style.display = 'block';

    // Your totals (from the recorded swaps, so they can never drift)
    var totalGive = 0, totalReceive = 0;
    for (var i = 0; i < swapPartners.length; i++) {
        var cnt = partnerCounts(swapPartners[i]);
        swapPartners[i].give = cnt.give;
        swapPartners[i].receive = cnt.receive;
        totalGive += cnt.give;
        totalReceive += cnt.receive;
    }
    var netBalance = totalReceive - totalGive;
    var balanceColor = netBalance > 0 ? '#27ae60' : netBalance < 0 ? '#e74c3c' : '#888';
    totalEl.innerHTML = 'Your total: <span style="color:#27ae60;">+' + totalReceive + ' receive</span> / <span style="color:#e74c3c;">-' + totalGive + ' give</span> = <span style="color:' + balanceColor + ';">' + (netBalance >= 0 ? '+' : '') + netBalance + '</span>' +
        (crossSwaps.length ? ' <span style="color:#93c5fd;">&middot; ' + crossSwaps.length + ' trade' + (crossSwaps.length === 1 ? '' : 's') + ' between partner lines</span>' : '');

    var shown = shownPartners(), nShown = shown.length;
    var html = '';
    swapPartners.forEach(function (p) {
        var isActive = activePartner && activePartner.lineKey === p.lineKey;
        var isShown = shown.indexOf(p) !== -1;
        var col = isShown ? SLOT_COLORS[shown.indexOf(p)] : '#555';
        var net = p.receive - p.give;
        var netColor = net > 0 ? '#27ae60' : net < 0 ? '#e74c3c' : '#888';
        var cc = crossCounts(p);
        html += '<div class="pchip" data-key="' + p.lineKey + '" title="Click to select L' + p.displayNum + '" style="display:flex; align-items:center; gap:6px; background:' + (isActive ? '#2e1065' : '#16213e') + '; border:2px solid ' + (isActive ? '#fff' : col) + '; box-shadow:' + (isActive ? '0 0 0 2px ' + col : 'none') + '; border-radius:6px; padding:5px 9px; cursor:pointer;">';
        html += '<span style="width:10px; height:10px; border-radius:50%; background:' + col + '; display:inline-block;"></span>';
        html += '<span style="font-weight:bold; color:#fff;">L' + p.displayNum + '</span>';
        html += '<span style="font-size:10px; color:#ccc;">' + p.displayLabel.split('-')[1].substring(0, 15) + '</span>';
        html += '<span title="Swaps with you" style="font-size:10px; color:' + netColor + '; border-left:1px solid #444; padding-left:6px;">you +' + p.receive + '/-' + p.give + ' (' + (net >= 0 ? '+' : '') + net + ')</span>';
        if (cc.got || cc.gave) html += '<span title="Trades with your other partner lines" style="font-size:10px; color:#93c5fd; border-left:1px solid #444; padding-left:6px;">others +' + cc.got + '/-' + cc.gave + '</span>';
        html += '<label data-act="show" title="Show this line as a row (up to 3 at once)" style="font-size:10px; color:#ddd; display:flex; align-items:center; gap:3px; cursor:pointer; border-left:1px solid #444; padding-left:6px;"><input type="checkbox" data-act="show"' + (p.show !== false ? ' checked' : '') + (p.show === false && nShown >= PARTNER_ROWS ? ' disabled' : '') + '>Show</label>';
        html += '<button data-act="remove" title="Remove this partner" style="background:#e74c3c; color:#fff; border:none; border-radius:3px; width:18px; height:18px; font-size:12px; cursor:pointer; line-height:1;">&times;</button>';
        html += '</div>';
    });
    list.innerHTML = html;
    if (!list.getAttribute('data-ready')) {
        list.setAttribute('data-ready', '1');
        list.addEventListener('click', function (e) {
            var chip = e.target.closest ? e.target.closest('.pchip') : null;
            if (!chip) return;
            var k = chip.getAttribute('data-key');
            var act = e.target.getAttribute('data-act');
            if (act === 'remove') { e.stopPropagation(); removeSwapPartner(k); return; }
            if (act === 'show') { if (e.target.tagName === 'INPUT') togglePartnerShow(k); return; }
            setActivePartner(k);
        });
    }
}

function partnerCounts(p) {
    var c = { give: 0, receive: 0 };
    var sw = p.swaps || {};
    for (var d in sw) { if (sw[d].dir === 'give') c.give++; else if (sw[d].dir === 'receive') c.receive++; }
    return c;
}

// ---------- Swap engine: every swap is recorded so it can be undone or dragged back ----------
var OFF_LIKE = ['--', '', 'OFF', 'VAC', 'HOL', 'PPT', 'PTD', 'LYB', 'SW-OFF', 'SWAP-OFF', 'COMP-OFF'];

function clearDragState() {
    draggedValue = null;
    draggedType = null;
    draggedSourceCell = null;
}

function niceDate(dateStr) {
    var p = String(dateStr).split('-').map(Number);
    var d = new Date(p[0], p[1] - 1, p[2]);
    return ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getMonth()] + ' ' + d.getDate();
}

function mainCellFor(dateStr) {
    return document.querySelector('.shift-cell[data-date="' + dateStr + '"]');
}

// Which partner swap (if any) uses this day on YOUR line?
function findSwapForMainDate(mainDate) {
    for (var i = 0; i < swapPartners.length; i++) {
        var sw = swapPartners[i].swaps || {};
        for (var d in sw) {
            if (sw[d].mainDate === mainDate) return { partner: swapPartners[i], partnerDate: d, rec: sw[d] };
        }
    }
    return null;
}

function baseShift(text) {
    return String(text).replace(/^SW-/, '');
}

// Drag from a partner row onto YOUR row
function receiveShiftFromPartner(compareCell, mainCell) {
    var p = partnerOfCell(compareCell) || activePartner;
    if (!p || !compareCell || !mainCell) return;
    activePartner = p;
    var pDate = compareCell.getAttribute('data-date');
    var mDate = mainCell.getAttribute('data-date');
    var rec = p.swaps[pDate];
    var x = crossFor(p.lineKey, pDate);
    if (x) {
        alert(x.role === 'to'
            ? 'That shift came from ' + lineTag(x.other) + ' (a trade between partner lines). Drag it back to ' + lineTag(x.other) + ' first if you want to take it yourself.'
            : niceDate(pDate) + ' on L' + p.displayNum + ' was traded to ' + lineTag(x.other) + '.');
        return;
    }
    if (rec && rec.dir === 'give') {
        // This is YOUR shift that you gave them - dragging it back undoes that swap
        if (rec.mainDate !== mDate) {
            alert('That is the shift you gave L' + p.displayNum + ' from ' + niceDate(rec.mainDate) + '. Drag it back to ' + niceDate(rec.mainDate) + ' to undo the swap.');
            return;
        }
        saveToUndo();
        mainCell.textContent = rec.mainBefore;
        updateCellColor(mainCell);
        delete p.swaps[pDate];
        refreshPartnerViews();
        return;
    }
    if (rec && rec.dir === 'receive') {
        alert('You already took this shift (it is on your ' + niceDate(rec.mainDate) + ').');
        return;
    }
    var shift = compareCell.getAttribute('data-value');
    if (p.edits && p.edits[pDate] !== undefined) {
        alert('You changed L' + p.displayNum + ' on ' + niceDate(pDate) + ' to ' + p.edits[pDate] + '. Put their day back (or use UNDO) before swapping it.');
        return;
    }
    if (!shift || shift === '--') return;
    var existing = findSwapForMainDate(mDate);
    if (existing) {
        alert(niceDate(mDate) + ' is already part of a swap with L' + existing.partner.displayNum + '. Undo that swap first.');
        return;
    }
    var current = mainCell.textContent.trim();
    if (pDate !== mDate && !confirm('Their shift is on ' + niceDate(pDate) + ' but you dropped it on ' + niceDate(mDate) + '. Swaps are usually the same day. Do it anyway?')) return;
    if (OFF_LIKE.indexOf(current.toUpperCase()) === -1 && !confirm('You already work ' + current + ' on ' + niceDate(mDate) + '. Replace it with SW-' + shift + '?')) return;
    saveToUndo();
    p.swaps[pDate] = { dir: 'receive', mainDate: mDate, mainBefore: current, shift: shift };
    mainCell.textContent = 'SW-' + shift;
    updateCellColor(mainCell);
    refreshPartnerViews();
}

// Drag YOUR shift onto a partner row (or Give Shift Mode click)
function giveShiftToPartner(mainCell, compareCell) {
    var p = partnerOfCell(compareCell) || activePartner;
    if (!p || !mainCell || !compareCell) return;
    activePartner = p;
    var pDate = compareCell.getAttribute('data-date');
    var mDate = mainCell.getAttribute('data-date');
    var current = mainCell.textContent.trim();
    var mine = findSwapForMainDate(mDate);
    if (mine && mine.rec.dir === 'receive') {
        // A shift you took from a partner - dragging it back to them undoes that swap
        if (mine.partner === p && mine.partnerDate === pDate) {
            saveToUndo();
            mainCell.textContent = mine.rec.mainBefore;
            updateCellColor(mainCell);
            delete p.swaps[pDate];
            refreshPartnerViews();
        } else {
            alert('That shift came from L' + mine.partner.displayNum + ' on ' + niceDate(mine.partnerDate) + '. To undo it, drag it back to the L' + mine.partner.displayNum + ' row on ' + niceDate(mine.partnerDate) + '.');
        }
        return;
    }
    if (mine) {
        alert(niceDate(mDate) + ' is already part of a swap with L' + mine.partner.displayNum + '.');
        return;
    }
    if (!current || current === '--' || current === 'SW-OFF') return;
    if (p.swaps[pDate]) {
        alert(niceDate(pDate) + ' already has a swap with L' + p.displayNum + '. Undo that one first.');
        return;
    }
    var x = crossFor(p.lineKey, pDate);
    if (x) {
        alert(niceDate(pDate) + ' on L' + p.displayNum + ' is already part of a trade with ' + lineTag(x.other) + '. Undo that first.');
        return;
    }
    if (p.edits && p.edits[pDate] !== undefined) {
        alert('You changed L' + p.displayNum + ' on ' + niceDate(pDate) + ' to ' + p.edits[pDate] + '. Put their day back (or use UNDO) before swapping onto it.');
        return;
    }
    if (pDate !== mDate && !confirm('You are giving your ' + niceDate(mDate) + ' shift onto their ' + niceDate(pDate) + '. Swaps are usually the same day. Do it anyway?')) return;
    var theirs = compareCell.getAttribute('data-value') || '--';
    if (theirs !== '--' && !confirm('L' + p.displayNum + ' already works ' + theirs + ' on ' + niceDate(pDate) + '. Give them your shift anyway?')) return;
    saveToUndo();
    p.swaps[pDate] = { dir: 'give', mainDate: mDate, mainBefore: current, shift: baseShift(current) };
    mainCell.textContent = 'SW-OFF';
    updateCellColor(mainCell);
    refreshPartnerViews();
}

// Redraw the partner rows and balances from the recorded swaps
function refreshPartnerViews() {
    renderPartnerRows();
    updatePartnersPanel();
}

// Kept for compatibility (counts now come from the recorded swaps)
function trackSwap(direction) {
    updatePartnersPanel();
}

function clearAllPartners() {
    var any = crossSwaps.length || swapPartners.some(function (p) { return Object.keys(p.swaps || {}).length || Object.keys(p.edits || {}).length; });
    if (any && !confirm('Clear all partners? Your swaps stay on your schedule, but they will no longer be tracked or counted, and any changes or trades you made on partner lines are dropped.')) return;
    swapPartners = [];
    crossSwaps = [];
    activePartner = null;
    comparisonLineData = null;
    updatePartnersPanel();
    clearComparisonLine();
}

// ---------- Partner row edits: time off, shifts, specials and COMP WK on the partner's line ----------
// Kept in partner.edits[date] = code. The partner row shows: swap > your edit for them > their pattern.
function partnerEdits(p) { p = p || activePartner; if (!p) return {}; if (!p.edits) p.edits = {}; return p.edits; }

function placementCode(value, type) {
    // Same choices as dropping on your own line. Returns null on Cancel.
    if (type === 'shift') {
        var c = prompt('Is this shift a:\\n1 = Regular assignment\\n2 = SWAP with coworker\\n3 = OT (Overtime)\\n4 = DT (Double Time)\\n5 = PTD (Paid Trade Day)\\n\\nEnter 1, 2, 3, 4, or 5:');
        if (c === null) return null;
        if (c === '2') return 'SW-' + value;
        if (c === '3') return 'OT-' + value;
        if (c === '4') return 'DT-' + value;
        if (c === '5') return 'PTD-' + value;
        return value;
    }
    if (type === 'special') {
        var s = prompt(value + ' - Is this:\\n1 = COMP time\\n2 = OT (Overtime)\\n\\nEnter 1 or 2:');
        if (s === null) return null;
        if (s === '1') return 'C-' + value;
        if (s === '2') return 'OT-' + value;
        return value;
    }
    return value;
}

function partnerDayLocked(dateStr, quiet) {
    if (activePartner && activePartner.swaps && activePartner.swaps[dateStr]) {
        if (!quiet) alert(niceDate(dateStr) + ' on L' + activePartner.displayNum + ' is part of a swap with you. Undo the swap first (drag it back, or use UNDO).');
        return true;
    }
    var x = activePartner ? crossFor(activePartner.lineKey, dateStr) : null;
    if (x) {
        if (!quiet) alert(niceDate(dateStr) + ' on L' + activePartner.displayNum + ' is part of a trade with ' + lineTag(x.other) + '. Undo the trade first (drag it back, or use UNDO).');
        return true;
    }
    return false;
}

function setPartnerDay(dateStr, text) {
    var base = lineCodeOn(activePartner.lineKey, dateStr);
    var ed = partnerEdits();
    if (text === base) delete ed[dateStr]; else ed[dateStr] = String(text).slice(0, 20);
}

// Put a code on one partner day (one UNDO step)
function editPartnerCell(cell, value, type) {
    var cp = partnerOfCell(cell);
    if (cp) activePartner = cp;
    if (!activePartner || !cell) return;
    var d = cell.getAttribute('data-date');
    if (partnerDayLocked(d)) return;
    if (type === 'compwork') {
        showDeskPopup(cell, function (code) { saveToUndo(); setPartnerDay(d, code); refreshPartnerViews(); });
        return;
    }
    var text = placementCode(value, type);
    if (text === null) return;
    saveToUndo();
    setPartnerDay(d, text);
    refreshPartnerViews();
}

// Drops from the palette onto the partner row, and Quick Apply clicks on the partner row
(function () {
    var PALETTE = ['timeoff', 'shift', 'special', 'compwork'];
    function cmp(e) { return e.target && e.target.closest ? e.target.closest('.compare-row.visible .compare-cell') : null; }
    document.addEventListener('dragover', function (e) {
        var c = cmp(e);
        if (c && PALETTE.indexOf(draggedType) !== -1 && !draggedSourceCell) { e.preventDefault(); c.classList.add('drag-over'); }
    });
    document.addEventListener('drop', function (e) {
        var c = cmp(e);
        if (!c || PALETTE.indexOf(draggedType) === -1 || draggedSourceCell) return;
        e.preventDefault();
        c.classList.remove('drag-over');
        var v = draggedValue, t = draggedType;
        clearDragState();
        editPartnerCell(c, v, t);
    });
    var lastPartnerQuick = null;
    document.addEventListener('mousedown', function (e) {
        if (!quickApplyValue) { lastPartnerQuick = null; return; }
        var c = cmp(e);
        if (!c) return;
        var cpp = partnerOfCell(c);
        if (cpp) activePartner = cpp;
        if (!activePartner) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey && lastPartnerQuick && lastPartnerQuick !== c && document.body.contains(lastPartnerQuick) &&
            (quickApplyType === 'timeoff' || !quickApplyType)) {
            var slotNow = c.closest('.compare-row').getAttribute('data-slot');
            var cells = Array.prototype.slice.call(document.querySelectorAll('.compare-row.visible[data-slot="' + slotNow + '"] .compare-cell[data-date]'));
            var a = cells.indexOf(lastPartnerQuick), b = cells.indexOf(c);
            if (a > -1 && b > -1) {
                if (a > b) { var t = a; a = b; b = t; }
                saveToUndo();
                var skipped = 0;
                for (var j = a; j <= b; j++) {
                    var d = cells[j].getAttribute('data-date');
                    if (partnerDayLocked(d, true)) { skipped++; continue; }
                    setPartnerDay(d, quickApplyValue);
                }
                refreshPartnerViews();
                if (skipped) alert(skipped + ' partner day(s) that are part of a swap or trade were left alone.');
                lastPartnerQuick = c;
                return;
            }
        }
        editPartnerCell(c, quickApplyValue, quickApplyType || 'timeoff');
        lastPartnerQuick = c;
    }, true);
})();

function cleanEdits(ed) {
    var out = {};
    if (!ed || typeof ed !== 'object') return out;
    for (var d in ed) if (/^\\d{4}-\\d{1,2}-\\d{1,2}$/.test(d) && ed[d] !== null && ed[d] !== undefined) out[d] = String(ed[d]).slice(0, 20);
    return out;
}

// Initialize on page load
window.addEventListener('DOMContentLoaded', function() {
    loadAllLinesForDropdown();
});

// ---------- Partner rows: up to 3 partner lines show at once, each in its own beige row ----------
var PARTNER_ROWS = 3;
var SLOT_COLORS = ['#ff8c00', '#0d9488', '#7c3aed'];
function partnerByKey(k) { for (var i = 0; i < swapPartners.length; i++) if (swapPartners[i].lineKey === k) return swapPartners[i]; return null; }
function shownPartners() { return swapPartners.filter(function (p) { return p.show !== false; }).slice(0, PARTNER_ROWS); }
function partnerOfCell(cell) {
    var tr = cell && cell.closest ? cell.closest('.compare-row') : null;
    return tr ? partnerByKey(tr.getAttribute('data-line')) : null;
}
function slotColorOf(p) { var s = shownPartners().indexOf(p); return s >= 0 ? SLOT_COLORS[s] : '#555'; }
// A trade between two partner lines on this line and day (if any)
function crossFor(lineKey, d) {
    for (var i = 0; i < crossSwaps.length; i++) {
        var x = crossSwaps[i];
        if (x.date !== d) continue;
        if (x.from === lineKey) return { x: x, role: 'from', other: x.to, idx: i };
        if (x.to === lineKey) return { x: x, role: 'to', other: x.from, idx: i };
    }
    return null;
}
function crossCounts(p) {
    var c = { got: 0, gave: 0 };
    crossSwaps.forEach(function (x) { if (x.to === p.lineKey) c.got++; if (x.from === p.lineKey) c.gave++; });
    return c;
}
function lineTag(k) { var p = partnerByKey(k); return p ? 'L' + p.displayNum : (k === CURRENT_LINE ? 'your line' : 'L' + k); }

function renderPartnerRows() {
    var shown = shownPartners();
    for (var s = 0; s < PARTNER_ROWS; s++) {
        var p = shown[s] || null;
        var rows = document.querySelectorAll('.compare-row[data-slot="' + s + '"]');
        for (var r = 0; r < rows.length; r++) {
            var tr = rows[r];
            var labels = tr.querySelectorAll('.month-label');
            if (!p) {
                tr.classList.remove('visible', 'active-row');
                tr.removeAttribute('data-line');
                for (var j = 0; j < labels.length; j++) labels[j].textContent = 'CMP';
                continue;
            }
            tr.classList.add('visible');
            tr.setAttribute('data-line', p.lineKey);
            tr.classList.toggle('active-row', p === activePartner);
            for (var j2 = 0; j2 < labels.length; j2++) { labels[j2].textContent = 'L' + p.displayNum; labels[j2].title = 'Line ' + p.displayLabel + ' (click to select)'; }
            var cells = tr.querySelectorAll('.compare-cell');
            for (var c = 0; c < cells.length; c++) paintPartnerCell(cells[c], p);
        }
    }
    setupComparisonDrag();
}

function paintPartnerCell(cell, p) {
    var d = cell.getAttribute('data-date');
    var base = lineCodeOn(p.lineKey, d);
    var rec = p.swaps ? p.swaps[d] : null;
    var x = crossFor(p.lineKey, d);
    var edited = !rec && !x && p.edits && p.edits[d] !== undefined;
    cell.textContent = partnerDayText(p, d);
    cell.setAttribute('data-value', base);
    cell.setAttribute('draggable', 'true');
    cell.style.background = '';
    cell.style.color = '';
    cell.classList.toggle('cmp-gave', !!((rec && rec.dir === 'receive') || (x && x.role === 'from')));
    cell.classList.toggle('cmp-got', !!((rec && rec.dir === 'give') || (x && x.role === 'to')));
    cell.classList.toggle('cmp-edit', !!edited);
    cell.classList.toggle('off-day', base === '--' && !rec && !x && !edited);
    cell.title = x ? (x.role === 'from' ? 'Gave this shift to ' + lineTag(x.other) : 'Took this shift from ' + lineTag(x.other)) + ' (drag it back to undo)'
        : rec ? (rec.dir === 'receive' ? 'You took this shift' : 'You gave them your shift')
        : edited ? 'Changed: their line has ' + base + ' here' : '';
}

// Kept for older callers
function displayComparisonLine() { renderPartnerRows(); }

var comparisonEventsReady = false;
function setupComparisonDrag() {
    var compareCells = document.querySelectorAll('.compare-row.visible .compare-cell');
    for (var i = 0; i < compareCells.length; i++) compareCells[i].classList.add('swap-target');
    if (comparisonEventsReady) return;
    comparisonEventsReady = true;

    function cmpCell(e) { return e.target && e.target.closest ? e.target.closest('.compare-row.visible .compare-cell') : null; }
    function rowOf(c) { return c && c.closest ? c.closest('.compare-row') : null; }

    // Click a partner's name tag to select that line
    document.addEventListener('click', function (e) {
        var lab = e.target && e.target.closest ? e.target.closest('.compare-row.visible .month-label') : null;
        if (!lab) return;
        var pl = partnerByKey(rowOf(lab).getAttribute('data-line'));
        if (pl && pl !== activePartner) setActivePartner(pl.lineKey);
    });

    // Give Shift Mode: click their day to give the selected shift
    document.addEventListener('click', function (e) {
        var c = cmpCell(e);
        if (c && selectedMainCell) {
            e.preventDefault();
            e.stopPropagation();
            var p = partnerOfCell(c);
            if (p) activePartner = p;
            swapToComparisonCell(c);
        }
    }, true);

    // Drag FROM a partner row (to your line, or to another partner row)
    document.addEventListener('dragstart', function (e) {
        var c = cmpCell(e);
        if (!c) return;
        var p = partnerOfCell(c);
        if (!p) { e.preventDefault(); return; }
        var d = c.getAttribute('data-date');
        var rec = p.swaps[d], x = crossFor(p.lineKey, d);
        var edited = p.edits && p.edits[d] !== undefined;
        var shift = c.getAttribute('data-value');
        var ok = (rec && rec.dir === 'give') || (x && x.role === 'to') ||
            (!rec && !x && !edited && shift && OFF_LIKE.indexOf(String(shift).toUpperCase()) === -1);
        if (!ok) { e.preventDefault(); return; }
        activePartner = p;
        draggedValue = rec ? rec.shift : x ? x.x.shift : shift;
        draggedType = 'swap';
        draggedSourceCell = c;
        e.dataTransfer.effectAllowed = 'copy';
    });

    document.addEventListener('dragend', function (e) {
        if (cmpCell(e)) clearDragState();
    });

    // Drop ON a partner row: your shift, or a shift from another partner row
    document.addEventListener('dragover', function (e) {
        var c = cmpCell(e);
        if (!c) return;
        if (draggedType === 'mainshift' || (draggedType === 'swap' && draggedSourceCell && rowOf(draggedSourceCell) !== rowOf(c))) {
            e.preventDefault();
            c.classList.add('drag-over');
        }
    });
    document.addEventListener('dragleave', function (e) {
        var c = cmpCell(e);
        if (c) c.classList.remove('drag-over');
    });
    document.addEventListener('drop', function (e) {
        var c = cmpCell(e);
        if (!c) return;
        if (draggedType !== 'mainshift' && draggedType !== 'swap') return;   // palette drops are handled elsewhere
        e.preventDefault();
        c.classList.remove('drag-over');
        var src = draggedSourceCell, t = draggedType;
        clearDragState();
        if (!src) return;
        if (t === 'mainshift') { giveShiftToPartner(src, c); return; }
        if (rowOf(src) !== rowOf(c)) tradeBetweenPartners(src, c);
    });
}

// Drag a shift from one partner row to another (straight up or down, same day)
function tradeBetweenPartners(srcCell, dstCell) {
    var A = partnerOfCell(srcCell), B = partnerOfCell(dstCell);
    if (!A || !B || A === B) return;
    var d = srcCell.getAttribute('data-date'), d2 = dstCell.getAttribute('data-date');
    var xa = crossFor(A.lineKey, d);
    // dragging a traded shift back to the line it came from undoes the trade
    if (xa && xa.role === 'to') {
        if (xa.other === B.lineKey && d2 === d) {
            saveToUndo();
            crossSwaps.splice(xa.idx, 1);
            activePartner = B;
            refreshPartnerViews();
            return;
        }
        alert('That shift came from ' + lineTag(xa.other) + ' on ' + niceDate(d) + '. To undo it, drag it back to ' + lineTag(xa.other) + ' on ' + niceDate(d) + '.');
        return;
    }
    if (A.swaps[d]) {
        alert(A.swaps[d].dir === 'give'
            ? 'That is YOUR shift on L' + A.displayNum + ' (you gave it to them). Drag it back to your line to undo that swap.'
            : niceDate(d) + ' on L' + A.displayNum + ' is part of a swap with you. Undo that first.');
        return;
    }
    if (d2 !== d) { alert('Trades between partner lines go straight up or down. Drop it on the same day (' + niceDate(d) + ') on L' + B.displayNum + '.'); return; }
    if (xa) { alert(niceDate(d) + ' on L' + A.displayNum + ' is already part of a trade with ' + lineTag(xa.other) + '. Undo that first.'); return; }
    if (A.edits && A.edits[d] !== undefined) { alert('You changed L' + A.displayNum + ' on ' + niceDate(d) + ' to ' + A.edits[d] + '. Put their day back (or use UNDO) first.'); return; }
    var shift = lineCodeOn(A.lineKey, d);
    if (!shift || OFF_LIKE.indexOf(String(shift).toUpperCase()) !== -1) return;
    var xb = crossFor(B.lineKey, d);
    if (B.swaps[d] || xb) { alert(niceDate(d) + ' on L' + B.displayNum + ' is already part of a ' + (xb ? 'trade with ' + lineTag(xb.other) : 'swap with you') + '. Undo that first.'); return; }
    if (B.edits && B.edits[d] !== undefined) { alert('You changed L' + B.displayNum + ' on ' + niceDate(d) + ' to ' + B.edits[d] + '. Put their day back (or use UNDO) first.'); return; }
    var theirs = lineCodeOn(B.lineKey, d);
    if (OFF_LIKE.indexOf(String(theirs).toUpperCase()) === -1 && !confirm('L' + B.displayNum + ' already works ' + theirs + ' on ' + niceDate(d) + '. Give them the L' + A.displayNum + ' shift anyway?')) return;
    saveToUndo();
    crossSwaps.push({ from: A.lineKey, to: B.lineKey, date: d, shift: shift });
    activePartner = B;
    refreshPartnerViews();
}

function clearComparisonLine() {
    comparisonLineData = null;
    activePartner = null;
    document.getElementById('compareLineSelect').value = '';
    document.getElementById('partnerDropdownText').textContent = '-- Select a line --';
    document.getElementById('comparePreview').style.display = 'none';
    var compareRows = document.querySelectorAll('.compare-row');
    for (var i = 0; i < compareRows.length; i++) {
        compareRows[i].classList.remove('visible', 'active-row');
        compareRows[i].removeAttribute('data-line');
        var labels = compareRows[i].querySelectorAll('.month-label');
        for (var j = 0; j < labels.length; j++) labels[j].textContent = 'CMP';
    }
    var compareCells = document.querySelectorAll('.compare-cell');
    for (var c = 0; c < compareCells.length; c++) {
        compareCells[c].textContent = '--';
        compareCells[c].removeAttribute('draggable');
        compareCells[c].removeAttribute('data-value');
        compareCells[c].style.background = '';
        compareCells[c].style.color = '';
        compareCells[c].classList.remove('cmp-gave', 'cmp-got', 'cmp-edit');
        compareCells[c].title = '';
    }
}

// Line switcher functionality
function toggleLineDropdown() {
    var options = document.getElementById('lineDropdownOptions');
    options.classList.toggle('show');
}

// Close all dropdowns when clicking outside
document.addEventListener('click', function(e) {
    // Close line selector dropdown
    if (!e.target.closest('#lineDropdown')) {
        var lineOpts = document.getElementById('lineDropdownOptions');
        if (lineOpts) lineOpts.classList.remove('show');
    }
    // Close partner dropdown
    if (!e.target.closest('#partnerDropdown')) {
        var partnerOpts = document.getElementById('partnerDropdownOptions');
        if (partnerOpts) partnerOpts.classList.remove('show');
    }
    // Close Your Edit line picker dropdown (on main page)
    if (!e.target.closest('#yourEditLineDropdown')) {
        var yourEditOpts = document.getElementById('yourEditLineDropdownOptions');
        if (yourEditOpts) yourEditOpts.classList.remove('show');
    }
});

function renderPatternPreviewHTML(days) {
    var html = '<div class="line-pattern">';
    for (var i = 0; i < days.length; i++) {
        var d = days[i];
        var isOff = d === '--' || d === '-';
        var cls = isOff ? 'off' : 'work';
        var text = isOff ? '--' : d.substring(0, 3);
        html += '<div class="pattern-day ' + cls + '">' + text + '</div>';
    }
    html += '</div>';
    return html;
}

function populateLineSelector() {
    var container = document.getElementById('lineDropdownOptions');
    if (!container) return;

    // Group lines by type
    var ssomLines = [];
    var somLines = [];

    Object.keys(allLinesData).forEach(function(lineKey) {
        var line = allLinesData[lineKey];
        if (line.lineDesc && line.lineDesc.toUpperCase().includes('SSOM')) {
            ssomLines.push(lineKey);
        } else {
            somLines.push(lineKey);
        }
    });

    // Sort by display number
    ssomLines.sort(function(a, b) { return allLinesData[a].displayNum - allLinesData[b].displayNum; });
    somLines.sort(function(a, b) { return allLinesData[a].displayNum - allLinesData[b].displayNum; });

    var html = '';

    // Add SSOM header and lines
    if (ssomLines.length > 0) {
        html += '<div style="padding:6px 10px; color:#e94560; font-weight:bold; font-size:10px; border-bottom:1px solid #333;">SSOM Lines</div>';
        ssomLines.forEach(function(lineKey) {
            var line = allLinesData[lineKey];
            if (line.lineNbr === CURRENT_LINE) return; // Skip current line
            var days = line.days || [];
            html += '<div class="line-dropdown-option" onclick="selectLine(\\'' + lineKey + '\\')">';
            html += '<span class="line-name">Line ' + line.displayNum + ' (' + line.lineDesc + ')</span>';
            html += renderPatternPreviewHTML(days);
            html += '</div>';
        });
    }

    // Add SOM header and lines
    if (somLines.length > 0) {
        html += '<div style="padding:6px 10px; color:#4ecca3; font-weight:bold; font-size:10px; border-bottom:1px solid #333;">SOM Lines</div>';
        somLines.forEach(function(lineKey) {
            var line = allLinesData[lineKey];
            if (line.lineNbr === CURRENT_LINE) return; // Skip current line
            var days = line.days || [];
            html += '<div class="line-dropdown-option" onclick="selectLine(\\'' + lineKey + '\\')">';
            html += '<span class="line-name">Line ' + line.displayNum + ' (' + line.lineDesc + ')</span>';
            html += renderPatternPreviewHTML(days);
            html += '</div>';
        });
    }

    container.innerHTML = html;
}

function selectLine(lineKey) {
    // Store the selected line and go back - main page will detect and reopen
    sessionStorage.setItem('switchToLine', lineKey);
    history.back();
}

function goBackToMain() {
    history.back();
}

// Initialize line selector on page load
window.addEventListener('DOMContentLoaded', function() {
    populateLineSelector();
});

// Quick Apply: click cells to apply selected shift
document.addEventListener('mousedown', function(e) {
    if (!quickApplyValue) return;
    if (!e.target.classList.contains('shift-cell')) return;

    e.preventDefault();
    e.stopPropagation();

    var cell = e.target;

    // Shift+Click for range selection
    if (e.shiftKey && lastQuickApplyCell && lastQuickApplyCell !== cell) {
        var allCells = document.querySelectorAll('.shift-cell');
        var startIdx = -1;
        var endIdx = -1;
        for (var i = 0; i < allCells.length; i++) {
            if (allCells[i] === lastQuickApplyCell) startIdx = i;
            if (allCells[i] === cell) endIdx = i;
        }
        if (startIdx > -1 && endIdx > -1) {
            if (startIdx > endIdx) { var tmp = startIdx; startIdx = endIdx; endIdx = tmp; }
            saveToUndo();
            var skipped = 0;
            for (var j = startIdx; j <= endIdx; j++) {
                if (findSwapForMainDate(allCells[j].getAttribute('data-date'))) { skipped++; continue; }
                allCells[j].textContent = quickApplyValue;
                updateCellColor(allCells[j]);
            }
            if (skipped) alert(skipped + ' day(s) that are part of a swap were left alone.');
            lastQuickApplyCell = cell;
            return;
        }
    }

    if (findSwapForMainDate(cell.getAttribute('data-date'))) {
        alert('This day is part of a swap. Undo the swap first (drag it back, or use UNDO).');
        return;
    }
    if (quickApplyType === 'compwork') {
        showDeskPopup(cell);   // undo point is saved when a desk is picked
        return;
    }
    var newText = quickApplyValue;
    if (quickApplyType === 'shift') {
        var choice = prompt('Is this shift a:\\n1 = Regular\\n2 = SWAP\\n3 = OT\\n4 = DT\\n5 = PTD (Paid Trade Day)\\n\\nEnter 1-5:');
        if (choice === null) return;   // Cancel = no change
        if (choice === '2') newText = 'SW-' + quickApplyValue;
        else if (choice === '3') newText = 'OT-' + quickApplyValue;
        else if (choice === '4') newText = 'DT-' + quickApplyValue;
        else if (choice === '5') newText = 'PTD-' + quickApplyValue;
    } else if (quickApplyType === 'special') {
        var specChoice = prompt(quickApplyValue + ' - Is this:\\n1 = COMP\\n2 = OT\\n\\nEnter 1 or 2:');
        if (specChoice === null) return;   // Cancel = no change
        if (specChoice === '1') newText = 'C-' + quickApplyValue;
        else if (specChoice === '2') newText = 'OT-' + quickApplyValue;
    }
    saveToUndo();
    cell.textContent = newText;
    updateCellColor(cell);
    lastQuickApplyCell = cell;
}, true);

// ---- Save / Open a plan file (JSON) ----
var PLAN_APP = 'PolishBid-YourEdit';

function planFileName() {
    return 'YourEdit_Line' + CURRENT_LINE + '_' + CURRENT_BID_YEAR + '-' + (CURRENT_BID_YEAR + 1) + '.json';
}

function showPlanToast(msg, isError) {
    var t = document.getElementById('planToast');
    if (!t) {
        t = document.createElement('div');
        t.id = 'planToast';
        t.style.cssText = 'position:fixed; bottom:24px; left:50%; transform:translateX(-50%); z-index:30000; padding:12px 20px; border-radius:8px; font:bold 14px Arial, sans-serif; box-shadow:0 6px 20px rgba(0,0,0,0.4); max-width:90vw;';
        document.body.appendChild(t);
    }
    t.style.background = isError ? '#e74c3c' : '#16213e';
    t.style.color = isError ? '#fff' : '#4ecca3';
    t.style.border = '2px solid ' + (isError ? '#c0392b' : '#4ecca3');
    t.textContent = msg;
    t.style.display = 'block';
    clearTimeout(t._timer);
    t._timer = setTimeout(function () { t.style.display = 'none'; }, 6000);
}

function buildPlan() {
    var all = document.querySelectorAll('.shift-cell');
    var orig = originalState && originalState.cells ? originalState.cells : [];
    var days = {}, marks = {};
    for (var i = 0; i < all.length; i++) {
        var c = all[i], d = c.getAttribute('data-date');
        if (!d) continue;
        var t = c.textContent.trim();
        var o = orig[i] ? String(orig[i].text).trim() : null;
        if (o === null || t !== o) days[d] = t;
        if (c.classList.contains('mylife')) {
            marks[d] = { p: c.classList.contains('mylife-prefer') ? 'prefer' : 'must', l: (MY_LIFE[d] && MY_LIFE[d].l) || 'My Life date' };
        }
    }
    return {
        app: PLAN_APP,
        version: 1,
        bidYear: CURRENT_BID_YEAR,
        line: CURRENT_LINE,
        savedAt: new Date().toISOString(),
        days: days,
        marks: marks,
        partners: swapPartners.map(function (p) { return { lineKey: p.lineKey, swaps: JSON.parse(JSON.stringify(p.swaps || {})), edits: JSON.parse(JSON.stringify(p.edits || {})), show: p.show !== false }; }),
        crossSwaps: JSON.parse(JSON.stringify(crossSwaps)),
        activePartner: activePartner ? activePartner.lineKey : null
    };
}

function savePlan() {
    var plan = buildPlan();
    var blob = new Blob([JSON.stringify(plan, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = planFileName();
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
    var n = Object.keys(plan.days).length, s = 0;
    plan.partners.forEach(function (p) { s += Object.keys(p.swaps).length; });
    showPlanToast('Saved ' + planFileName() + ' (' + n + ' changed ' + (n === 1 ? 'day' : 'days') + ', ' + s + ' ' + (s === 1 ? 'swap' : 'swaps') + '). Use OPEN to load it later.');
}

// ===== Save to Excel (.xlsx) - built in, no library needed =====
function xlEsc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function xlHex(rgb, dflt) {
    var m = /rgba?[(](\\d+)[, ]+(\\d+)[, ]+(\\d+)(?:[, ]+([0-9.]+))?/.exec(rgb || '');
    if (!m || (m[4] !== undefined && parseFloat(m[4]) === 0)) return dflt;
    function h(n) { var s = (+n).toString(16).toUpperCase(); return s.length < 2 ? '0' + s : s; }
    return 'FF' + h(m[1]) + h(m[2]) + h(m[3]);
}
function xlCol(n) { var s = ''; n++; while (n > 0) { var r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; }

function XlBook() {
    this.sheets = [];
    this.fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
    this.fonts = ['<font><sz val="10"/><name val="Arial"/></font>'];
    this.borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>'];
    this.xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
    this.styleMap = {};
}
// st: {fill:'FFRRGGBB', bold:true, color:'FFRRGGBB', size:10, border:'thin'|'red', align:'center', wrap:true}
XlBook.prototype.style = function (st) {
    if (!st) return 0;
    var key = JSON.stringify(st);
    if (this.styleMap[key] !== undefined) return this.styleMap[key];
    var fillId = 0, fontId = 0, borderId = 0;
    if (st.fill) { this.fills.push('<fill><patternFill patternType="solid"><fgColor rgb="' + st.fill + '"/><bgColor indexed="64"/></patternFill></fill>'); fillId = this.fills.length - 1; }
    if (st.bold || st.color || st.size) {
        this.fonts.push('<font>' + (st.bold ? '<b/>' : '') + '<sz val="' + (st.size || 10) + '"/>' + (st.color ? '<color rgb="' + st.color + '"/>' : '') + '<name val="Arial"/></font>');
        fontId = this.fonts.length - 1;
    }
    if (st.border) {
        var red = st.border === 'red', s = red ? 'medium' : 'thin', c = red ? 'FFFF0000' : 'FFBFBFBF';
        var one = function (n) { return '<' + n + ' style="' + s + '"><color rgb="' + c + '"/></' + n + '>'; };
        this.borders.push('<border>' + one('left') + one('right') + one('top') + one('bottom') + '<diagonal/></border>');
        borderId = this.borders.length - 1;
    }
    var align = (st.align || st.wrap) ? '<alignment' + (st.align ? ' horizontal="' + st.align + '" vertical="center"' : '') + (st.wrap ? ' wrapText="1"' : '') + '/>' : '';
    this.xfs.push('<xf numFmtId="0" fontId="' + fontId + '" fillId="' + fillId + '" borderId="' + borderId + '" xfId="0"' +
        (fillId ? ' applyFill="1"' : '') + (fontId ? ' applyFont="1"' : '') + (borderId ? ' applyBorder="1"' : '') + (align ? ' applyAlignment="1">' + align + '</xf>' : '/>'));
    this.styleMap[key] = this.xfs.length - 1;
    return this.styleMap[key];
};
// rows: array of arrays of cells; a cell is a value or {v:value, s:style}
XlBook.prototype.addSheet = function (name, rows, opts) {
    opts = opts || {};
    var self = this, xml = [];
    rows.forEach(function (row, r) {
        if (!row) return;
        var cells = [];
        row.forEach(function (cell, c) {
            if (cell === null || cell === undefined) return;
            var v = (typeof cell === 'object') ? cell.v : cell, s = (typeof cell === 'object') ? self.style(cell.s) : 0;
            var ref = xlCol(c) + (r + 1);
            if (typeof v === 'number' && isFinite(v)) cells.push('<c r="' + ref + '" s="' + s + '"><v>' + v + '</v></c>');
            else if (v === '' || v === null || v === undefined) cells.push('<c r="' + ref + '" s="' + s + '"/>');
            else cells.push('<c r="' + ref + '" s="' + s + '" t="inlineStr"><is><t xml:space="preserve">' + xlEsc(v) + '</t></is></c>');
        });
        var ht = opts.heights && opts.heights[r] ? ' ht="' + opts.heights[r] + '" customHeight="1"' : '';
        xml.push('<row r="' + (r + 1) + '"' + ht + '>' + cells.join('') + '</row>');
    });
    var cols = (opts.widths || []).map(function (w, i) { return '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>'; }).join('');
    var pane = opts.freezeRow ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="' + opts.freezeRow + '" topLeftCell="A' + (opts.freezeRow + 1) + '" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : '';
    var merges = (opts.merges && opts.merges.length) ? '<mergeCells count="' + opts.merges.length + '">' + opts.merges.map(function (m) { return '<mergeCell ref="' + m + '"/>'; }).join('') + '</mergeCells>' : '';
    var setup = opts.landscape ? '<pageMargins left="0.25" right="0.25" top="0.4" bottom="0.4" header="0.2" footer="0.2"/><pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>' : '';
    var fit = opts.landscape ? '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>' : '';
    var brks = (opts.breaks && opts.breaks.length) ? '<rowBreaks count="' + opts.breaks.length + '" manualBreakCount="' + opts.breaks.length + '">' + opts.breaks.map(function (r) { return '<brk id="' + r + '" max="16383" man="1"/>'; }).join('') + '</rowBreaks>' : '';
    this.sheets.push({
        name: name.replace(/[:\\\\/?*\\[\\]]/g, ' ').slice(0, 31),
        xml: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
            fit + pane + (cols ? '<cols>' + cols + '</cols>' : '') + '<sheetData>' + xml.join('') + '</sheetData>' + merges + setup + brks + '</worksheet>',
        printTitleRow: opts.printTitleRow || 0
    });
};
XlBook.prototype.toBlob = function () {
    var H = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
    var files = [];
    var ct = H + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>';
    var wbSheets = '', wbRels = ''; var defNames = '';
    this.sheets.forEach(function (s, i) {
        ct += '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>';
        wbSheets += '<sheet name="' + xlEsc(s.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>';
        if (s.printTitleRow) defNames += '<definedName name="_xlnm.Print_Titles" localSheetId="' + i + '">' + xlEsc(String.fromCharCode(39) + s.name + String.fromCharCode(39)) + '!$' + s.printTitleRow + ':$' + s.printTitleRow + '</definedName>';
        wbRels += '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>';
        files.push(['xl/worksheets/sheet' + (i + 1) + '.xml', s.xml]);
    });
    ct += '</Types>';
    var n = this.sheets.length;
    wbRels += '<Relationship Id="rId' + (n + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>';
    files.unshift(['[Content_Types].xml', ct],
        ['_rels/.rels', H + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
        ['xl/workbook.xml', H + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' + wbSheets + '</sheets>' + (defNames ? '<definedNames>' + defNames + '</definedNames>' : '') + '</workbook>'],
        ['xl/_rels/workbook.xml.rels', H + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + wbRels + '</Relationships>'],
        ['xl/styles.xml', H + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
            '<fonts count="' + this.fonts.length + '">' + this.fonts.join('') + '</fonts>' +
            '<fills count="' + this.fills.length + '">' + this.fills.join('') + '</fills>' +
            '<borders count="' + this.borders.length + '">' + this.borders.join('') + '</borders>' +
            '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
            '<cellXfs count="' + this.xfs.length + '">' + this.xfs.join('') + '</cellXfs>' +
            '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>']);
    return new Blob([xlZip(files)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
};
var XL_CRC = null;
function xlCrc(bytes) {
    if (!XL_CRC) { XL_CRC = []; for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); XL_CRC[n] = c >>> 0; } }
    var crc = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) crc = XL_CRC[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
}
// Minimal ZIP writer (stored, no compression) - all Excel needs
function xlZip(files) {
    var enc = new TextEncoder(), parts = [], central = [], offset = 0;
    function u16(v) { return [v & 255, (v >>> 8) & 255]; }
    function u32(v) { return [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]; }
    files.forEach(function (f) {
        var name = enc.encode(f[0]), data = enc.encode(f[1]), crc = xlCrc(data);
        var common = [].concat(u16(20), u16(0x0800), u16(0), u16(0), u16(0x21), u32(crc), u32(data.length), u32(data.length), u16(name.length));
        var local = new Uint8Array([].concat(u32(0x04034b50), common, u16(0)));
        parts.push(local, name, data);
        central.push(new Uint8Array([].concat(u32(0x02014b50), u16(20), common, u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset))), name);
        offset += local.length + name.length + data.length;
    });
    var cdSize = 0; central.forEach(function (c) { cdSize += c.length; });
    var end = new Uint8Array([].concat(u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length), u32(cdSize), u32(offset), u16(0)));
    return new Blob(parts.concat(central, [end]));
}

// ---- one line's year, colored like the main line on the page ----
var XL_PROBE = null;
function xlColorsFor(code) {
    // Run the code through the page's own coloring so Excel matches the screen exactly
    if (!XL_PROBE) {
        var tbl = document.createElement('table');
        tbl.className = 'year-table';
        tbl.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;';
        var tr = tbl.insertRow();
        XL_PROBE = tr.insertCell();
        XL_PROBE.className = 'shift-cell';
        document.body.appendChild(tbl);
    }
    XL_PROBE.textContent = code;
    updateCellColor(XL_PROBE);
    var cs = getComputedStyle(XL_PROBE);
    return { fill: xlHex(cs.backgroundColor, 'FFFFFFFF'), color: xlHex(cs.color, 'FF000000') };
}

function xlHolidays() {
    var holName = {};
    var hrows = document.querySelectorAll('[data-hdate]');
    for (var hi = 0; hi < hrows.length; hi++) {
        var tr = hrows[hi].closest('tr');
        holName[hrows[hi].getAttribute('data-hdate')] = tr && tr.cells[0] ? tr.cells[0].textContent.trim() : 'Holiday';
    }
    return holName;
}

function xlDate(d) { var p = d.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }

// What a partner's day looks like right now (swap > your change for them > their pattern)
function partnerDayText(p, d) {
    var rec = p.swaps ? p.swaps[d] : null;
    if (rec && rec.dir === 'receive') return 'SW-OFF';
    if (rec && rec.dir === 'give') return 'SW-' + rec.shift;
    var x = typeof crossFor === 'function' ? crossFor(p.lineKey, d) : null;
    if (x) return x.role === 'from' ? 'SW-OFF' : 'SW-' + x.x.shift;
    if (p.edits && p.edits[d] !== undefined) return p.edits[d];
    return lineCodeOn(p.lineKey, d);
}

// Data for YOUR line, read from the page
function excelDataMine() {
    var holName = xlHolidays();
    var cells = document.querySelectorAll('.shift-cell[data-date]');
    var orig = originalState && originalState.cells ? originalState.cells : [];
    var all = document.querySelectorAll('.shift-cell');
    var origByDate = {};
    for (var oi = 0; oi < all.length; oi++) { var od = all[oi].getAttribute('data-date'); if (od && orig[oi]) origByDate[od] = String(orig[oi].text).trim(); }
    var list = [];
    for (var i = 0; i < cells.length; i++) {
        var c = cells[i], d = c.getAttribute('data-date'), cs = getComputedStyle(c), text = c.textContent.trim();
        list.push({
            d: d, dt: xlDate(d), text: text, was: origByDate[d] !== undefined ? origByDate[d] : text,
            fill: xlHex(cs.backgroundColor, 'FFFFFFFF'), color: xlHex(cs.color, 'FF000000'),
            hol: !!holName[d] || c.classList.contains('holiday-cell'),
            ml: c.classList.contains('mylife') ? ((MY_LIFE[d] && MY_LIFE[d].l) || 'My Life date') : ''
        });
    }
    var swapRows = swapPartners.map(function (p) {
        var c = partnerCounts(p);
        return { label: 'L' + p.displayNum + '-' + String(p.displayLabel.split('-')[1] || ''), received: c.receive, gave: c.give };
    });
    return {
        lineLabel: 'Line ' + CURRENT_LINE, fileLine: CURRENT_LINE, holName: holName, list: list, hasMyLife: true,
        swapRows: swapRows, note: 'This is your own plan from Your Edit. It does not change your real bid.'
    };
}

// Data for a PARTNER's line, from the swaps and changes recorded with them
function excelDataPartner(p) {
    var holName = xlHolidays();
    var cells = document.querySelectorAll('.shift-cell[data-date]');
    var list = [];
    for (var i = 0; i < cells.length; i++) {
        var d = cells[i].getAttribute('data-date');
        var text = partnerDayText(p, d), col = xlColorsFor(text);
        list.push({ d: d, dt: xlDate(d), text: text, was: lineCodeOn(p.lineKey, d), fill: col.fill, color: col.color, hol: !!holName[d], ml: '' });
    }
    var c = partnerCounts(p);
    return {
        lineLabel: 'Line ' + p.displayLabel, fileLine: p.lineKey, holName: holName, list: list, hasMyLife: false,
        swapRows: [{ label: 'L' + CURRENT_LINE, received: c.give, gave: c.receive }].concat(   // their side of the swaps
            swapPartners.filter(function (q) { return q !== p; }).map(function (q) {
                var got = 0, gave = 0;
                crossSwaps.forEach(function (x) { if (x.to === p.lineKey && x.from === q.lineKey) got++; if (x.from === p.lineKey && x.to === q.lineKey) gave++; });
                return { label: 'L' + q.displayLabel, received: got, gave: gave };
            }).filter(function (r) { return r.received || r.gave; })),
        note: 'Planned by Line ' + CURRENT_LINE + ' in Your Edit for swapping with L' + p.displayNum + '. It does not change anyone\\'s real bid.'
    };
}

function excelFileNameFor(lineKey) {
    return 'YourEdit_Line' + lineKey + '_' + CURRENT_BID_YEAR + '-' + (CURRENT_BID_YEAR + 1) + '.xlsx';
}
function excelFileName() { return excelFileNameFor(CURRENT_LINE); }

// Build one workbook (Year View, Schedule, Summary) for one line
var XL_DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var XL_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
var XL_HEART = String.fromCharCode(9829);
var XL_HDR = { fill: 'FF87CEEB', bold: true, align: 'center', border: 'thin' };
var XL_LBL = { fill: 'FFE0E0E0', bold: true, align: 'center', border: 'thin' };
var XL_DOWS = { fill: 'FFF5F5F5', color: 'FF555555', size: 8, align: 'center', border: 'thin' };
var XL_YEARS = function () { return CURRENT_BID_YEAR + '/' + (CURRENT_BID_YEAR + 1); };

function xlByMonth(list) {
    var byMonth = [], monthKey = {};
    list.forEach(function (inf) {
        var mk = inf.dt.getFullYear() + '-' + inf.dt.getMonth();
        if (monthKey[mk] === undefined) { monthKey[mk] = byMonth.length; byMonth.push({ y: inf.dt.getFullYear(), m: inf.dt.getMonth(), days: {} }); }
        byMonth[monthKey[mk]].days[inf.dt.getDate()] = inf;
    });
    return byMonth;
}
function xlTitle(o) { return XL_YEARS() + ' ' + o.lineLabel + ' - Your Edit'; }
function xlShort(o) { return 'L' + o.fileLine; }
function xlDayCell(inf) {
    return { v: inf.text + (inf.ml ? ' ' + XL_HEART : ''), s: { fill: inf.fill, color: inf.color, bold: true, size: 9, align: 'center', border: inf.hol ? 'red' : 'thin' } };
}
function xlEmptyDay() { return { v: '', s: { fill: 'FFD3D3D3', border: 'thin' } }; }

// Counts for one line
function xlStats(o) {
    var st = { workDays: 0, offDays: 0, changed: 0, holOff: 0, holTot: 0, mlCount: 0, mlOff: 0, patWork: 0, received: 0, gave: 0 };
    o.list.forEach(function (inf) {
        var isOff = OFF_LIKE.indexOf(inf.text.toUpperCase()) !== -1;
        if (isOff) st.offDays++; else st.workDays++;
        if (OFF_LIKE.indexOf(String(inf.was).toUpperCase()) === -1) st.patWork++;
        if (inf.was !== inf.text) st.changed++;
        if (o.holName[inf.d]) { st.holTot++; if (isOff) st.holOff++; }
        if (inf.ml) { st.mlCount++; if (isOff) st.mlOff++; }
    });
    (o.swapRows || []).forEach(function (r) { st.received += r.received; st.gave += r.gave; });
    return st;
}

// Sheet: Year View (looks like the page)
function xlYearSheet(o) {
    var rows = [], heights = {}, merges = [];
    rows.push([{ v: xlTitle(o), s: { bold: true, size: 14 } }]); merges.push('A1:AG1'); heights[0] = 22;
    rows.push([{ v: 'Saved ' + new Date().toLocaleString() + '   |   Red border = holiday' + (o.hasMyLife ? '   |   ' + XL_HEART + ' = My Life date' : ''), s: { size: 9, color: 'FF555555' } }]); merges.push('A2:AG2');
    var head = [{ v: '', s: XL_HDR }];
    for (var dn = 1; dn <= 31; dn++) head.push({ v: dn, s: XL_HDR });
    head.push({ v: '', s: XL_HDR });
    rows.push(head);
    xlByMonth(o.list).forEach(function (mo) {
        var name = XL_MON[mo.m], last = new Date(mo.y, mo.m + 1, 0).getDate();
        var r1 = [{ v: '', s: XL_LBL }], r2 = [{ v: name, s: XL_LBL }];
        for (var day = 1; day <= 31; day++) {
            var inf = mo.days[day];
            if (day > last || !inf) { r1.push(xlEmptyDay()); r2.push(xlEmptyDay()); continue; }
            r1.push({ v: XL_DOW[inf.dt.getDay()], s: XL_DOWS });
            r2.push(xlDayCell(inf));
        }
        r1.push({ v: '', s: XL_LBL }); r2.push({ v: name, s: XL_LBL });
        rows.push(r1); heights[rows.length - 1] = 12;
        rows.push(r2); heights[rows.length - 1] = 22;
    });
    var widths = [8]; for (var w = 0; w < 31; w++) widths.push(8.5); widths.push(8);
    return { rows: rows, opts: { widths: widths, heights: heights, merges: merges, landscape: true } };
}

// Sheet: Schedule (one row per day)
function xlScheduleSheet(o) {
    var holName = o.holName;
    var srows = [[
        { v: 'Date', s: XL_HDR }, { v: 'Day', s: XL_HDR }, { v: 'Shift', s: XL_HDR }, { v: 'Pattern Shift', s: XL_HDR },
        { v: 'Changed', s: XL_HDR }, { v: 'Holiday', s: XL_HDR }
    ]];
    if (o.hasMyLife) srows[0].push({ v: 'My Life', s: XL_HDR });
    o.list.forEach(function (inf) {
        var row = [
            { v: (inf.dt.getMonth() + 1) + '/' + inf.dt.getDate() + '/' + inf.dt.getFullYear(), s: { border: 'thin', align: 'center' } },
            { v: XL_DOW[inf.dt.getDay()], s: { border: 'thin', align: 'center' } },
            { v: inf.text, s: { fill: inf.fill, color: inf.color, bold: true, align: 'center', border: inf.hol ? 'red' : 'thin' } },
            { v: inf.was, s: { border: 'thin', align: 'center', color: 'FF777777' } },
            { v: inf.was !== inf.text ? 'Yes' : '', s: { border: 'thin', align: 'center', bold: true, color: 'FF0000CC' } },
            { v: holName[inf.d] || '', s: { border: 'thin' } }
        ];
        if (o.hasMyLife) row.push({ v: inf.ml ? XL_HEART + ' ' + inf.ml : '', s: { border: 'thin', color: 'FFD81B60' } });
        srows.push(row);
    });
    return { rows: srows, opts: { widths: o.hasMyLife ? [12, 6, 12, 13, 9, 24, 28] : [12, 6, 12, 13, 9, 24], freezeRow: 1 } };
}

// Rows for the Summary sheet (one line)
function xlSummaryRows(o) {
    var st = xlStats(o);
    var k = { bold: true, border: 'thin', fill: 'FFF0F0F0' }, v = { border: 'thin', align: 'center' };
    var sum = [
        [{ v: xlTitle(o), s: { bold: true, size: 14 } }],
        [],
        [{ v: 'Work days in the line pattern', s: k }, { v: st.patWork, s: v }],
        [{ v: 'Work days now (after changes)', s: k }, { v: st.workDays, s: v }],
        [{ v: 'Days off now (incl. VAC, PPT, PTD, HOL, swaps off)', s: k }, { v: st.offDays, s: v }],
        [{ v: 'Holidays off', s: k }, { v: st.holOff + ' of ' + st.holTot, s: v }],
        [{ v: 'Days changed from the pattern', s: k }, { v: st.changed, s: v }]
    ];
    if (o.hasMyLife) sum.push([{ v: 'My Life dates', s: k }, { v: st.mlCount ? (st.mlOff + ' of ' + st.mlCount + ' off') : 'none', s: v }]);
    sum.push([]);
    if (o.swapRows && o.swapRows.length) {
        sum.push([{ v: 'Swap partner', s: XL_HDR }, { v: 'Received', s: XL_HDR }, { v: 'Gave', s: XL_HDR }, { v: 'Balance', s: XL_HDR }]);
        o.swapRows.forEach(function (r) {
            var bal = r.received - r.gave;
            sum.push([{ v: r.label, s: { border: 'thin', bold: true } }, { v: r.received, s: v }, { v: r.gave, s: v },
                { v: (bal > 0 ? '+' : '') + bal, s: { border: 'thin', align: 'center', bold: true, color: bal === 0 ? 'FF15803D' : 'FFB91C1C' } }]);
        });
        sum.push([]);
    }
    sum.push([{ v: o.note, s: { size: 9, color: 'FF777777' } }]);
    return sum;
}
var XL_SUM_WIDTHS = [44, 14, 12, 12];

function buildExcelFor(o) {
    var wb = new XlBook();
    var y = xlYearSheet(o), s = xlScheduleSheet(o);
    wb.addSheet('Year View', y.rows, y.opts);
    wb.addSheet('Schedule', s.rows, s.opts);
    wb.addSheet('Summary', xlSummaryRows(o), { widths: XL_SUM_WIDTHS });
    return wb;
}

// ONE file, a tab per line: each line's Year View, then each line's day list, then one Summary
function buildExcelTabs(datas) {
    var wb = new XlBook();
    datas.forEach(function (o) { var y = xlYearSheet(o); wb.addSheet(xlShort(o) + (o.hasMyLife ? ' (you)' : ''), y.rows, y.opts); });
    datas.forEach(function (o) { var s = xlScheduleSheet(o); wb.addSheet(xlShort(o) + ' Days', s.rows, s.opts); });
    var sum = [];
    datas.forEach(function (o, i) {
        if (i) { sum.push([]); sum.push([]); }
        sum = sum.concat(xlSummaryRows(o));
    });
    wb.addSheet('Summary', sum, { widths: XL_SUM_WIDTHS });
    return wb;
}

// Name-tag color for a line, same as the page (your line is dark)
function xlTagColor(o) {
    if (o.hasMyLife) return 'FF1F2937';
    var p = partnerByKey(o.fileLine), c = p ? slotColorOf(p) : '#555555';
    if (c.length === 4) c = '#' + c.charAt(1) + c.charAt(1) + c.charAt(2) + c.charAt(2) + c.charAt(3) + c.charAt(3);
    return 'FF' + c.slice(1).toUpperCase();
}

// ONE file, side by side by month (like the Your Edit screen)
function buildExcelSideBySide(datas) {
    var wb = new XlBook();
    var n = datas.length, rows = [], heights = {}, merges = [], breaks = [];
    var last = xlCol(32);
    var names = datas.map(function (o) { return xlShort(o) + (o.hasMyLife ? ' (you)' : ''); });
    rows.push([{ v: XL_YEARS() + ' Your Edit - ' + names.join(', ') + ' side by side', s: { bold: true, size: 14 } }]); merges.push('A1:' + last + '1'); heights[0] = 22;
    rows.push([{ v: 'Saved ' + new Date().toLocaleString() + '   |   Red border = holiday   |   SW = swap   |   ' + XL_HEART + ' = My Life date (your line)', s: { size: 9, color: 'FF555555' } }]); merges.push('A2:' + last + '2');
    rows.push([]);
    // Summary at the top: one block of 3 columns per line
    var stats = datas.map(xlStats);
    var k = { bold: true, border: 'thin', fill: 'FFF0F0F0' }, v = { border: 'thin', align: 'center' };
    function sumRow(label, fn, styleFn) {
        var r = [{ v: label, s: k }], rn = rows.length + 1;
        datas.forEach(function (o, i) {
            var c0 = 1 + i * 3;
            r[c0] = { v: fn(o, stats[i]), s: styleFn ? styleFn(o, stats[i]) : v };
            r[c0 + 1] = { v: '', s: v }; r[c0 + 2] = { v: '', s: v };
            merges.push(xlCol(c0) + rn + ':' + xlCol(c0 + 2) + rn);
        });
        rows.push(r);
    }
    sumRow('Line', function (o) { return names[datas.indexOf(o)]; }, function (o) { return { fill: xlTagColor(o), color: 'FFFFFFFF', bold: true, align: 'center', border: 'thin' }; });
    sumRow('Work days', function (o, s) { return s.workDays; });
    sumRow('Days off', function (o, s) { return s.offDays; });
    sumRow('Days changed', function (o, s) { return s.changed; });
    sumRow('Holidays off', function (o, s) { return s.holOff + ' of ' + s.holTot; });
    sumRow('Shifts received', function (o, s) { return s.received; });
    sumRow('Shifts given', function (o, s) { return s.gave; });
    sumRow('Balance', function (o, s) { var b = s.received - s.gave; return (b > 0 ? '+' : '') + b; },
        function (o, s) { return { border: 'thin', align: 'center', bold: true, color: s.received === s.gave ? 'FF15803D' : 'FFB91C1C' }; });
    rows.push([{ v: 'Received / given counts all swaps, with you and between partners. Planned in Your Edit by Line ' + CURRENT_LINE + '. It does not change anyone' + String.fromCharCode(39) + 's real bid.', s: { size: 9, color: 'FF777777' } }]);
    merges.push('A' + rows.length + ':' + last + rows.length);
    rows.push([]);
    // Day numbers across the top (frozen on screen, repeated on every printed page)
    var head = [{ v: '', s: XL_HDR }];
    for (var dn = 1; dn <= 31; dn++) head.push({ v: dn, s: XL_HDR });
    head.push({ v: '', s: XL_HDR });
    rows.push(head);
    var headRow = rows.length;
    // Months: weekday row, then one row per line; page breaks only between months
    var months = datas.map(function (o) { return xlByMonth(o.list); });
    var block = 14 + n * 22 + 6, budget = 980, used = 0;
    rows.forEach(function (r, i) { used += heights[i] || 15; });
    months[0].forEach(function (mo, mi) {
        if (used + block > budget && mi > 0) { breaks.push(rows.length); used = 15; }
        used += block;
        var name = XL_MON[mo.m] + ' ' + mo.y, lastDay = new Date(mo.y, mo.m + 1, 0).getDate();
        var r1 = [{ v: name, s: { fill: 'FFE0E0E0', bold: true, align: 'center', border: 'thin', size: 9 } }];
        for (var day = 1; day <= 31; day++) {
            var inf0 = mo.days[day];
            r1.push(day > lastDay || !inf0 ? xlEmptyDay() : { v: XL_DOW[inf0.dt.getDay()], s: XL_DOWS });
        }
        r1.push({ v: XL_MON[mo.m], s: XL_LBL });
        rows.push(r1); heights[rows.length - 1] = 14;
        datas.forEach(function (o, i) {
            var tag = { fill: xlTagColor(o), color: 'FFFFFFFF', bold: true, align: 'center', border: 'thin', size: 9 };
            var mm = months[i][mi], r = [{ v: names[i], s: tag }];
            for (var d2 = 1; d2 <= 31; d2++) {
                var inf = mm ? mm.days[d2] : null;
                r.push(d2 > lastDay || !inf ? xlEmptyDay() : xlDayCell(inf));
            }
            r.push({ v: xlShort(o), s: tag });
            rows.push(r); heights[rows.length - 1] = 22;
        });
        rows.push([]); heights[rows.length - 1] = 6;
    });
    var widths = [13]; for (var w = 0; w < 31; w++) widths.push(8.5); widths.push(10);
    wb.addSheet('Side by Side', rows, { widths: widths, heights: heights, merges: merges, landscape: true, freezeRow: headRow, breaks: breaks, printTitleRow: headRow });
    return wb;
}

// Kept for anything that still calls it: your line only
function buildExcelWorkbook() { return buildExcelFor(excelDataMine()); }

function downloadBlob(blob, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
}

function excelJobsFor(keys) {
    var jobs = [];
    keys.forEach(function (key) {
        if (key === CURRENT_LINE) { jobs.push({ key: key, name: excelFileName(), data: function () { return excelDataMine(); } }); return; }
        for (var i = 0; i < swapPartners.length; i++) if (swapPartners[i].lineKey === key) {
            (function (p) { jobs.push({ key: p.lineKey, name: excelFileNameFor(p.lineKey), data: function () { return excelDataPartner(p); } }); })(swapPartners[i]);
        }
    });
    return jobs;
}

function excelCombinedName(keys, mode) {
    var first = keys[0], rest = keys.slice(1).map(function (k) { return 'L' + k; });
    return 'YourEdit_Line' + first + (rest.length ? '_with_' + rest.join('_') : '') + '_' + CURRENT_BID_YEAR + '-' + (CURRENT_BID_YEAR + 1) +
        (mode === 'side' ? '_side-by-side' : '') + '.xlsx';
}

// Download the chosen lines.
// mode: 'separate' = one file each (spaced out so the browser takes them all)
//       'tabs'     = one file, a tab per line
//       'side'     = one file, all lines side by side by month
function exportExcelLines(keys, mode) {
    var jobs = excelJobsFor(keys);
    if (!jobs.length) return;
    try {
        if (jobs.length > 1 && (mode === 'tabs' || mode === 'side')) {
            var datas = jobs.map(function (j) { return j.data(); });
            var name = excelCombinedName(jobs.map(function (j) { return j.key; }), mode);
            downloadBlob((mode === 'side' ? buildExcelSideBySide(datas) : buildExcelTabs(datas)).toBlob(), name);
            showPlanToast('Saved ' + name + ' for Excel: ' + jobs.length + ' lines in one file' + (mode === 'side' ? ', side by side by month.' : ', a tab for each line.'));
            return;
        }
        var made = jobs.map(function (j) { return { name: j.name, blob: buildExcelFor(j.data()).toBlob() }; });
        made.forEach(function (m, n) { setTimeout(function () { downloadBlob(m.blob, m.name); }, n * 700); });
        showPlanToast(made.length === 1
            ? 'Saved ' + made[0].name + ' for Excel. To reopen your plan in Your Edit later, use SAVE / OPEN (the plan file).'
            : 'Saved ' + made.length + ' Excel files: ' + made.map(function (m) { return m.name; }).join(', ') + '. If your browser asks, allow multiple downloads.');
    } catch (e) {
        showPlanToast('Could not make the Excel file: ' + e.message, true);
    }
}

function getExcelMode() {
    var m = 'separate';
    try { m = localStorage.getItem('polish_bid_excel_mode') || 'separate'; } catch (e) {}
    return (m === 'tabs' || m === 'side') ? m : 'separate';
}
function setExcelMode(m) { try { localStorage.setItem('polish_bid_excel_mode', m); } catch (e) {} }

function saveExcel() {
    if (!swapPartners.length) { exportExcelLines([CURRENT_LINE], 'separate'); return; }
    var old = document.getElementById('excelPickOverlay');
    if (old) old.remove();
    var ov = document.createElement('div');
    ov.id = 'excelPickOverlay';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:10000;display:flex;align-items:center;justify-content:center;';
    var boxCss = 'display:flex;align-items:center;gap:8px;background:#16213e;border:1px solid #333;border-radius:6px;padding:8px 10px;cursor:pointer;font-size:14px;';
    var rowsHtml = '<label style="' + boxCss + '"><input type="checkbox" value="' + CURRENT_LINE + '" checked> <b>My line</b> &nbsp;L' + CURRENT_LINE + '</label>';
    swapPartners.forEach(function (p) {
        rowsHtml += '<label style="' + boxCss + '"><input type="checkbox" value="' + p.lineKey + '"> Partner &nbsp;<b>L' + p.displayLabel + '</b></label>';
    });
    var mode = getExcelMode();
    var modeCss = 'display:flex;align-items:flex-start;gap:8px;padding:5px 4px;cursor:pointer;font-size:13px;';
    function modeOpt(val, title, sub) {
        return '<label style="' + modeCss + '"><input type="radio" name="xlMode" value="' + val + '"' + (mode === val ? ' checked' : '') + ' style="margin-top:3px;"><span><b>' + title + '</b><br><span style="font-size:11px;color:#aaa;">' + sub + '</span></span></label>';
    }
    ov.innerHTML = '<div style="background:#1a1a2e;color:#eee;border:2px solid #107c41;border-radius:10px;padding:18px 22px;min-width:340px;max-width:480px;font-family:Arial,sans-serif;">' +
        '<h3 style="margin:0 0 6px;color:#4ade80;">📊 Save to Excel</h3>' +
        '<div style="font-size:12px;color:#bbb;margin-bottom:12px;">Pick the lines you want, in the normal colors.</div>' +
        '<div id="xlPickList" style="display:flex;flex-direction:column;gap:8px;margin-bottom:10px;">' + rowsHtml + '</div>' +
        '<div style="font-size:12px;margin-bottom:12px;"><a href="#" id="xlAll" style="color:#93c5fd;">Select all</a> &nbsp;|&nbsp; <a href="#" id="xlNone" style="color:#93c5fd;">Clear</a></div>' +
        '<div id="xlModeBox" style="border-top:1px solid #333;padding-top:10px;margin-bottom:14px;">' +
        '<div style="font-size:12px;color:#4ade80;font-weight:bold;margin-bottom:4px;">With more than one line:</div>' +
        modeOpt('separate', 'Separate files', 'One Excel file for each line.') +
        modeOpt('tabs', 'One file, a tab per line', 'Each line on its own tab, plus a day list for each and one Summary.') +
        modeOpt('side', 'One file, side by side by month', 'Like the Your Edit screen: every line under each other, month by month. Prints landscape with page breaks only between months.') +
        '</div>' +
        '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
        '<button id="xlCancel" style="padding:8px 14px;background:#555;color:#fff;border:none;border-radius:5px;cursor:pointer;">Cancel</button>' +
        '<button id="xlGo" style="padding:8px 16px;background:#107c41;color:#fff;font-weight:bold;border:none;border-radius:5px;cursor:pointer;">Download</button>' +
        '</div></div>';
    document.body.appendChild(ov);
    var boxes = ov.querySelectorAll('#xlPickList input');
    var modeBox = ov.querySelector('#xlModeBox');
    function countChecked() { var c = 0; for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) c++; return c; }
    function refreshMode() { modeBox.style.opacity = countChecked() > 1 ? '1' : '0.45'; }
    for (var bi = 0; bi < boxes.length; bi++) boxes[bi].addEventListener('change', refreshMode);
    function setAll(v) { for (var i = 0; i < boxes.length; i++) boxes[i].checked = v; refreshMode(); }
    refreshMode();
    ov.querySelector('#xlAll').onclick = function (e) { e.preventDefault(); setAll(true); };
    ov.querySelector('#xlNone').onclick = function (e) { e.preventDefault(); setAll(false); };
    ov.querySelector('#xlCancel').onclick = function () { ov.remove(); };
    ov.addEventListener('click', function (e) { if (e.target === ov) ov.remove(); });
    ov.querySelector('#xlGo').onclick = function () {
        var keys = [];
        for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) keys.push(boxes[i].value);
        if (!keys.length) { alert('Check at least one line.'); return; }
        var r = ov.querySelector('input[name="xlMode"]:checked'), m = r ? r.value : 'separate';
        setExcelMode(m);
        ov.remove();
        exportExcelLines(keys, m);
    };
}

function openPlanPicker() {
    document.getElementById('planFileInput').click();
}

function onPlanFileChosen(input) {
    var f = input.files && input.files[0];
    input.value = '';
    if (!f) return;
    var r = new FileReader();
    r.onload = function () {
        var plan;
        try { plan = JSON.parse(r.result); } catch (e) { showPlanToast('That file is not a Your Edit plan.', true); return; }
        loadPlan(plan);
    };
    r.readAsText(f);
}

function isPlan(plan) {
    return plan && plan.app === PLAN_APP && typeof plan.line === 'string' && plan.days && typeof plan.days === 'object';
}

function loadPlan(plan) {
    if (!isPlan(plan)) { showPlanToast('That file is not a Your Edit plan.', true); return; }
    var y = Number(plan.bidYear);
    if (y !== CURRENT_BID_YEAR) {
        alert('That plan is for bid year ' + y + '-' + (y + 1) + '. This page is ' + CURRENT_BID_YEAR + '-' + (CURRENT_BID_YEAR + 1) + ', so the dates would not line up.');
        return;
    }
    if (plan.line !== CURRENT_LINE) {
        if (!allLinesData[plan.line]) { alert('That plan is for Line ' + plan.line + ', which is not in this bid year.'); return; }
        if (!confirm('That plan is for Line ' + plan.line + '. You are on Line ' + CURRENT_LINE + '. Switch to Line ' + plan.line + ' and load it?')) return;
        try { sessionStorage.setItem('yourEditPendingPlan', JSON.stringify(plan)); } catch (e) {}
        selectLine(plan.line);
        return;
    }
    applyPlan(plan);
}

function cleanSwaps(sw) {
    var out = {};
    if (!sw || typeof sw !== 'object') return out;
    for (var d in sw) {
        var r = sw[d];
        if (r && (r.dir === 'give' || r.dir === 'receive') && typeof r.mainDate === 'string') {
            out[d] = { dir: r.dir, mainDate: r.mainDate, mainBefore: String(r.mainBefore || '--').slice(0, 20), shift: String(r.shift || '').slice(0, 20) };
        }
    }
    return out;
}

// Trades between partner lines from a plan file: both lines must be partners, and a day can only be used once
function cleanCross(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    list.forEach(function (x) {
        if (!x || typeof x.date !== 'string' || x.from === x.to) return;
        var A = partnerByKey(x.from), B = partnerByKey(x.to);
        if (!A || !B) return;
        if (A.swaps[x.date] || B.swaps[x.date] || (A.edits && A.edits[x.date] !== undefined) || (B.edits && B.edits[x.date] !== undefined)) return;
        if (out.some(function (y) { return y.date === x.date && (y.from === x.from || y.to === x.from || y.from === x.to || y.to === x.to); })) return;
        out.push({ from: x.from, to: x.to, date: x.date, shift: String(x.shift || '').slice(0, 20) });
    });
    return out;
}

function partnerFromKey(lineKey, swaps, edits) {
    var info = allLinesData[lineKey];
    if (!info) return null;
    var sw = cleanSwaps(swaps), ed = cleanEdits(edits);
    for (var d in sw) delete ed[d];   // a swapped day can't also be edited
    return { lineKey: lineKey, displayLabel: info.displayNum + '-' + info.lineDesc, displayNum: info.displayNum, data: { days: info.days, lineKey: lineKey }, swaps: sw, edits: ed, show: true };
}

function applyPlan(plan) {
    saveToUndo();   // one UNDO takes the whole load back
    var all = document.querySelectorAll('.shift-cell');
    var orig = originalState && originalState.cells ? originalState.cells : [];
    var seen = {}, nMarks = 0;
    for (var i = 0; i < all.length; i++) {
        var c = all[i], d = c.getAttribute('data-date');
        if (orig[i]) { c.textContent = orig[i].text; c.className = orig[i].classes; }
        if (!d) continue;
        if (Object.prototype.hasOwnProperty.call(plan.days, d)) {
            c.textContent = String(plan.days[d]).slice(0, 20);
            updateCellColor(c);
            seen[d] = true;
        }
        c.classList.remove('mylife', 'mylife-prefer');
        var m = plan.marks && plan.marks[d];
        if (m) {
            c.classList.add('mylife');
            if (m.p === 'prefer') c.classList.add('mylife-prefer');
            if (!MY_LIFE[d]) MY_LIFE[d] = { p: m.p === 'prefer' ? 'prefer' : 'must', l: String(m.l || 'My Life date').slice(0, 80) };
            nMarks++;
        }
    }
    var skipped = Object.keys(plan.days).filter(function (k) { return !seen[k]; }).length;

    swapPartners = [];
    crossSwaps = [];
    activePartner = null;
    comparisonLineData = null;
    clearComparisonLine();
    var missing = 0, nSwaps = 0, nPEdits = 0;
    (plan.partners || []).forEach(function (pp) {
        var p = partnerFromKey(pp.lineKey, pp.swaps, pp.edits);
        if (p) { p.show = pp.show !== false; swapPartners.push(p); nSwaps += Object.keys(p.swaps).length; nPEdits += Object.keys(p.edits).length; } else { missing++; }
    });
    var nShow = 0;
    swapPartners.forEach(function (p) { if (p.show !== false) { nShow++; if (nShow > PARTNER_ROWS) p.show = false; } });
    crossSwaps = cleanCross(plan.crossSwaps);
    var act = null;
    for (var k = 0; k < swapPartners.length; k++) if (swapPartners[k].lineKey === plan.activePartner) act = swapPartners[k].lineKey;
    if (!act && swapPartners.length) act = swapPartners[0].lineKey;
    if (act) setActivePartner(act); else updatePartnersPanel();

    var when = plan.savedAt ? new Date(plan.savedAt).toLocaleString() : 'unknown time';
    var n = Object.keys(plan.days).length - skipped;
    showPlanToast('Loaded plan saved ' + when + ': ' + n + ' changed ' + (n === 1 ? 'day' : 'days') + ', ' + swapPartners.length + ' ' + (swapPartners.length === 1 ? 'partner' : 'partners') + ', ' + nSwaps + ' ' + (nSwaps === 1 ? 'swap' : 'swaps') + (nMarks ? ', ' + nMarks + ' My Life ' + (nMarks === 1 ? 'day' : 'days') : '') + (nPEdits ? ', ' + nPEdits + ' partner ' + (nPEdits === 1 ? 'change' : 'changes') : '') + (crossSwaps.length ? ', ' + crossSwaps.length + ' trade' + (crossSwaps.length === 1 ? '' : 's') + ' between partner lines' : '') + '. UNDO takes it back.' + (skipped || missing ? ' (' + (skipped + missing) + ' item(s) did not match this year and were skipped.)' : ''));
}

// Ctrl+S saves the plan file (instead of the browser's Save Page)
document.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && (e.key || '').toLowerCase() === 's') {
        e.preventDefault();
        savePlan();
    }
});

// A plan waiting from the bid page or from a line switch
window.addEventListener('DOMContentLoaded', function () {
    var raw = null;
    try { raw = sessionStorage.getItem('yourEditPendingPlan'); } catch (e) {}
    if (!raw) return;
    var plan = null;
    try { plan = JSON.parse(raw); } catch (e) {}
    if (plan && plan.line === CURRENT_LINE) {
        try { sessionStorage.removeItem('yourEditPendingPlan'); } catch (e) {}
        setTimeout(function () { loadPlan(plan); }, 0);
    }
});

// ================= AUTO-SWAP (5 On / 7 Off and 2-Day Pickup) =================
// Uses each line's real calendar (LINE_CAL), the 8-hour rest rule (relief = 09:00-21:00,
// X for X always OK), and records every day as a normal swap so UNDO / drag-back / SAVE work.
var AS_RELIEF_START = 9;
var AS_MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
var autoSwapState = null;

function asIsOff(c) { return !c || c === '--' || c === '-'; }
function asIsRelief(c) { return typeof c === 'string' && c.indexOf('XX') === 0; }
function asStart(c) {
    if (asIsOff(c)) return null;
    if (asIsRelief(c)) return AS_RELIEF_START;
    var m = String(c).match(/[EAMP]([0-9]{2})/);
    return m ? parseInt(m[1], 10) : null;
}
function asRestOK(a, b) {
    if (asIsRelief(a) && asIsRelief(b)) return true;
    var sa = asStart(a), sb = asStart(b);
    if (sa === null || sb === null) return true;
    return 12 + sb - sa >= 8;
}
function asDayIndex(dateStr) {
    var p = String(dateStr).split('-').map(Number);
    return Math.round((Date.UTC(p[0], p[1] - 1, p[2]) - Date.UTC(CURRENT_BID_YEAR, 3, 1)) / 86400000);
}
function asDateOf(idx) {
    var d = new Date(Date.UTC(CURRENT_BID_YEAR, 3, 1) + idx * 86400000);
    return d.getUTCFullYear() + '-' + (d.getUTCMonth() + 1) + '-' + d.getUTCDate();
}
function asNice(idx) {
    var d = new Date(Date.UTC(CURRENT_BID_YEAR, 3, 1) + idx * 86400000);
    return AS_MONTHS[d.getUTCMonth()] + ' ' + d.getUTCDate();
}
function asTotalDays() {
    return Math.round((Date.UTC(CURRENT_BID_YEAR + 1, 2, 31) - Date.UTC(CURRENT_BID_YEAR, 3, 1)) / 86400000) + 1;
}

// A line's real shift on a date (May changes and seasonal desks included)
function lineCodeOn(lineKey, dateStr) {
    var arr = LINE_CAL[lineKey];
    var i = asDayIndex(dateStr);
    if (arr && i >= 0 && i < arr.length && arr[i] !== null) return arr[i];
    var info = allLinesData[lineKey];
    if (!info || !info.days) return '--';
    var n = info.days.length;
    return info.days[((i % n) + n) % n] || '--';
}

// ---- pattern-level matching (12-day cycle) ----
function asRuns(daySet) {
    var s = {}, out = [];
    daySet.forEach(function (d) { s[d] = true; });
    if (daySet.length === 12) return [daySet.slice().sort(function (a, b) { return a - b; })];
    daySet.forEach(function (st) {
        if (s[(st + 11) % 12]) return;
        var r = [st], j = (st + 1) % 12;
        while (s[j]) { r.push(j); j = (j + 1) % 12; }
        out.push(r);
    });
    return out;
}
function asWork(p) { var w = []; for (var i = 0; i < 12; i++) if (!asIsOff(p[i])) w.push(i); return w; }
function asBlocks(p, n) { return asRuns(asWork(p)).filter(function (r) { return r.length === n; }); }
function asCyclicRestOK(p) {
    for (var i = 0; i < 12; i++) if (!asRestOK(p[i], p[(i + 1) % 12])) return false;
    return true;
}
function asSingleRun(p, len) { var r = asRuns(asWork(p)); return r.length === 1 && r[0].length === len; }

function autoSwapOptions(myKey, theirKey) {
    var mine = allLinesData[myKey] && allLinesData[myKey].days, theirs = allLinesData[theirKey] && allLinesData[theirKey].days;
    var out = [];
    if (!mine || !theirs || mine.length !== 12 || theirs.length !== 12) return out;
    if (allLinesData[myKey].lineDesc !== allLinesData[theirKey].lineDesc) return out;
    // 5 On / 7 Off by trading 3-day blocks: each picks up the other's 3 days next to their own 2 days
    asBlocks(mine, 3).forEach(function (X) {
        asBlocks(theirs, 3).forEach(function (Y) {
            if (!Y.every(function (i) { return asIsOff(mine[i]); }) || !X.every(function (i) { return asIsOff(theirs[i]); })) return;
            var nm = mine.slice(), nt = theirs.slice();
            X.forEach(function (i) { nm[i] = '--'; nt[i] = mine[i]; });
            Y.forEach(function (i) { nt[i] = '--'; nm[i] = theirs[i]; });
            if (asSingleRun(nm, 5) && asSingleRun(nt, 5) && asCyclicRestOK(nm) && asCyclicRestOK(nt)) {
                out.push({ type: '57-3', give: X, take: Y });
            }
        });
    });
    asBlocks(mine, 2).forEach(function (X) {          // my 2-day block
        asBlocks(theirs, 2).forEach(function (Y) {    // their 2-day block
            var yOffMine = Y.every(function (i) { return asIsOff(mine[i]); });
            var xOffTheirs = X.every(function (i) { return asIsOff(theirs[i]); });
            if (!yOffMine || !xOffTheirs) return;
            // 5 On / 7 Off: every cycle I take Y and give X; they take X and give Y
            var nm = mine.slice(), nt = theirs.slice();
            X.forEach(function (i) { nm[i] = '--'; nt[i] = mine[i]; });
            Y.forEach(function (i) { nt[i] = '--'; nm[i] = theirs[i]; });
            if (asSingleRun(nm, 5) && asSingleRun(nt, 5) && asCyclicRestOK(nm) && asCyclicRestOK(nt)) {
                out.push({ type: '57', give: X, take: Y });
            }
            // 2-Day Pickup: X and Y sit side by side (4 days); cycles alternate who works all 4
            var both = asRuns(X.concat(Y));
            if (both.length === 1 && both[0].length === 4) {
                var m1 = mine.slice(), t2 = theirs.slice();
                Y.forEach(function (i) { m1[i] = theirs[i]; });
                X.forEach(function (i) { t2[i] = mine[i]; });
                if (asCyclicRestOK(m1) && asCyclicRestOK(t2)) out.push({ type: '2d', give: X, take: Y });
            }
        });
    });
    var rank = { '57': 0, '57-3': 1, '2d': 2 };
    out.sort(function (a, b) { return rank[a.type] - rank[b.type]; });
    return out;
}

// ---- clean-schedule check ----
function scheduleIsClean() {
    var all = document.querySelectorAll('.shift-cell');
    var orig = originalState && originalState.cells ? originalState.cells : [];
    for (var i = 0; i < all.length; i++) {
        if (orig[i] && all[i].textContent.trim() !== String(orig[i].text).trim()) return false;
    }
    for (var p = 0; p < swapPartners.length; p++) if (Object.keys(swapPartners[p].swaps || {}).length || Object.keys(swapPartners[p].edits || {}).length) return false;
    if (crossSwaps.length) return false;
    return true;
}

var AUTO_SWAP_CAVEAT = 'Auto-Swap can only be done BEFORE vacation is bid or any other swaps are made. Both schedules must start clean.';

// ---- build the plan over real dates ----
function buildAutoSwapPlan(opt, fromIdx, toIdx, meFirst, keepEven) {
    var total = asTotalDays();
    var myCodes = [], theirCodes = [];
    for (var i = 0; i < total; i++) {
        var ds = asDateOf(i);
        var c = mainCellFor(ds);
        myCodes.push(c ? c.textContent.trim() : '--');
        theirCodes.push(lineCodeOn(activePartner.lineKey, ds));
    }
    var nm = myCodes.slice(), nt = theirCodes.slice();
    var applied = [], skipped = [];
    var cycles = Math.ceil(total / 12);
    var twoDayTurn = 0;
    // Map pattern days to real dates from an anchor so a block that wraps past
    // day 12 stays on back-to-back dates (e.g. days 12,1 -> Apr 12, Apr 13).
    function onDates(arr, anchor, s) { return arr.map(function (p) { return s + anchor + ((p - anchor + 12) % 12); }); }
    // 2-Day Pickup: the 4-day run (their 2 + my 2) is one unit per cycle
    var runStart = opt.type === '2d' ? asRuns(opt.give.concat(opt.take))[0][0] : 0;
    for (var k = 0; k < cycles; k++) {
        var s = k * 12;
        var takeIdx = [], giveIdx = [];
        if (opt.type === '57' || opt.type === '57-3') {
            takeIdx = onDates(opt.take, opt.take[0], s);
            giveIdx = onDates(opt.give, opt.give[0], s);
        } else {
            var iPickUp = (twoDayTurn % 2 === 0) === meFirst;
            if (iPickUp) takeIdx = onDates(opt.take, runStart, s);
            else giveIdx = onDates(opt.give, runStart, s);
        }
        var idxs = takeIdx.concat(giveIdx);
        if (idxs.some(function (x) { return x < fromIdx || x > toIdx || x >= total; })) continue;   // outside range
        if (opt.type === '2d') twoDayTurn++;
        var why = '';
        takeIdx.forEach(function (x) {
            if (!why && !asIsOff(nm[x])) why = 'you already work ' + nm[x] + ' on ' + asNice(x);
            if (!why && asIsOff(nt[x])) why = 'they are off on ' + asNice(x);
        });
        giveIdx.forEach(function (x) {
            if (!why && asIsOff(nm[x])) why = 'you are off on ' + asNice(x);
            if (!why && !asIsOff(nt[x])) why = 'they already work ' + nt[x] + ' on ' + asNice(x);
        });
        if (!why) {
            var keepM = nm.slice(), keepT = nt.slice();
            takeIdx.forEach(function (x) { nm[x] = nt[x]; nt[x] = '--'; });
            giveIdx.forEach(function (x) { nt[x] = nm[x]; nm[x] = '--'; });
            idxs.forEach(function (x) {
                [x - 1, x].forEach(function (a) {
                    if (why || a < 0 || a + 1 >= total) return;
                    if (!asRestOK(nm[a], nm[a + 1])) why = '8-hour rest (you) ' + asNice(a) + ' to ' + asNice(a + 1);
                    else if (!asRestOK(nt[a], nt[a + 1])) why = '8-hour rest (them) ' + asNice(a) + ' to ' + asNice(a + 1);
                });
            });
            if (why) { nm = keepM; nt = keepT; }
        }
        if (why) skipped.push({ cycle: k + 1, from: s, why: why });
        else applied.push({ cycle: k + 1, take: takeIdx, give: giveIdx });
    }
    var taken = 0, given = 0;
    applied.forEach(function (a) { taken += a.take.length; given += a.give.length; });
    var trimmed = null;
    if (keepEven && opt.type === '2d' && taken !== given) {
        for (var j = applied.length - 1; j >= 0; j--) {
            var a = applied[j];
            if ((taken > given && a.take.length) || (given > taken && a.give.length)) {
                trimmed = a; applied.splice(j, 1);
                taken -= a.take.length; given -= a.give.length;
                break;
            }
        }
    }
    return { applied: applied, skipped: skipped, taken: taken, given: given, trimmed: trimmed, myCodes: myCodes, theirCodes: theirCodes };
}

// ---- panel ----
function updateAutoSwapButton() {
    var btn = document.getElementById('autoSwapBtn');
    var copyBtn = document.getElementById('partnerCopyBtn');
    if (!btn) return;
    if (!activePartner) { btn.disabled = true; btn.title = 'Add a swap partner first'; if (copyBtn) copyBtn.disabled = true; return; }
    var opts = autoSwapOptions(CURRENT_LINE, activePartner.lineKey);
    var anyOpts = swapPartners.some(function (q) { return autoSwapOptions(CURRENT_LINE, q.lineKey).length > 0; });
    btn.disabled = !anyOpts;
    btn.title = swapPartners.length > 1 && anyOpts ? 'Set up a 5 On/7 Off or 2-Day Pickup swap with one of your partner lines (you pick which)'
        : opts.length ? 'Set up a 5 On/7 Off or 2-Day Pickup swap with L' + activePartner.displayNum + ' for you'
        : (allLinesData[CURRENT_LINE].lineDesc !== allLinesData[activePartner.lineKey].lineDesc
            ? 'Auto-Swap only works within the same group (SSOM with SSOM, SOM with SOM)'
            : 'L' + activePartner.displayNum + ' is not a 5 On/7 Off or 2-Day Pickup match with your line');
    btn.style.opacity = anyOpts ? '1' : '0.45';
    if (copyBtn) {
        var has = Object.keys(activePartner.swaps || {}).length > 0 || Object.keys(activePartner.edits || {}).length > 0 ||
            crossSwaps.some(function (x) { return x.from === activePartner.lineKey || x.to === activePartner.lineKey; });
        copyBtn.disabled = !has;
        copyBtn.style.opacity = has ? '1' : '0.45';
        copyBtn.title = has ? "Save a plan file for L" + activePartner.displayNum + " with the same swaps from their side" : 'Make swaps with this partner first';
    }
}

function asPatternStrip(days, hl, color) {
    var h = '<div style="display:flex; gap:2px;">';
    for (var i = 0; i < 12; i++) {
        var off = asIsOff(days[i]);
        var on = hl.indexOf(i) !== -1;
        h += '<div style="width:44px; text-align:center; font-size:9px; padding:2px 0; border-radius:3px; background:' + (off ? '#00d26a' : '#ffc000') + '; color:#000; border:' + (on ? '3px solid ' + color : '1px solid #333') + ';"><div style="font-size:8px; opacity:0.7;">' + (i + 1) + '</div><b>' + (off ? '--' : myLifeEsc(days[i])) + '</b></div>';
    }
    return h + '</div>';
}

// With more than one partner, ask which line to Auto-Swap with
function pickAutoSwapPartner(preferType) {
    var old = document.getElementById('asPickOverlay');
    if (old) old.remove();
    var ov = document.createElement('div');
    ov.id = 'asPickOverlay';
    ov.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.6); z-index:10000; display:flex; align-items:center; justify-content:center;';
    var rows = '';
    swapPartners.forEach(function (p) {
        var opts = autoSwapOptions(CURRENT_LINE, p.lineKey);
        var kinds = [];
        opts.forEach(function (o) { var k = o.type === '2d' ? '2-Day Pickup' : '5 On / 7 Off'; if (kinds.indexOf(k) === -1) kinds.push(k); });
        rows += '<button data-pick="' + p.lineKey + '"' + (opts.length ? '' : ' disabled') + ' style="display:flex; justify-content:space-between; gap:14px; width:100%; padding:10px 12px; margin:5px 0; border-radius:6px; border:2px solid ' + slotColorOf(p) + '; background:' + (opts.length ? '#16213e' : '#2a2a3a') + '; color:' + (opts.length ? '#fff' : '#777') + '; cursor:' + (opts.length ? 'pointer' : 'default') + '; font-size:14px;">' +
            '<b>L' + p.displayLabel + '</b><span style="font-size:12px;">' + (opts.length ? kinds.join(' &middot; ') : 'not a 5/7 or 2-Day match') + '</span></button>';
    });
    ov.innerHTML = '<div style="background:#1a1a2e; color:#eee; border:2px solid #9b59b6; border-radius:10px; padding:16px 20px; min-width:340px; max-width:460px; font-family:Arial,sans-serif;">' +
        '<h3 style="margin:0 0 6px; color:#c084fc;">&#9889; Auto-Swap with which line?</h3>' +
        '<div style="font-size:12px; color:#aaa; margin-bottom:8px;">You have more than one partner. Pick the line to set up a 5 On / 7 Off or 2-Day Pickup swap with.</div>' +
        rows + '<div style="text-align:right; margin-top:8px;"><button data-pick="" style="padding:7px 14px; background:#555; color:#fff; border:none; border-radius:5px; cursor:pointer;">Cancel</button></div></div>';
    document.body.appendChild(ov);
    ov.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('[data-pick]') : null;
        if (!b && e.target !== ov) return;
        var k = b ? b.getAttribute('data-pick') : '';
        if (b && b.disabled) return;
        ov.remove();
        if (k) openAutoSwap(preferType, k);
    });
}

function openAutoSwap(preferType, partnerKey) {
    if (!activePartner) { alert('Add a swap partner first, then click Auto-Swap.'); return; }
    if (partnerKey && partnerByKey(partnerKey)) setActivePartner(partnerKey);
    else if (swapPartners.length > 1) { pickAutoSwapPartner(preferType); return; }
    var opts = autoSwapOptions(CURRENT_LINE, activePartner.lineKey);
    if (!opts.length) { alert(document.getElementById('autoSwapBtn').title); return; }
    if (!scheduleIsClean()) {
        alert(AUTO_SWAP_CAVEAT + ' Your schedule already has changes or swaps. Use RESET (or UNDO) to start clean, then try again.');
        return;
    }
    if (!confirm(AUTO_SWAP_CAVEAT + ' Continue?')) return;
    var first = 0;
    for (var i = 0; i < opts.length; i++) if (preferType && opts[i].type.indexOf(preferType) === 0) { first = i; break; }
    autoSwapState = { opts: opts, sel: first, meFirst: true, keepEven: true, fromIdx: 0, toIdx: asTotalDays() - 1 };
    renderAutoSwapPanel();
}

function renderAutoSwapPanel() {
    var st = autoSwapState;
    var opt = st.opts[st.sel];
    var mine = allLinesData[CURRENT_LINE].days, theirs = allLinesData[activePartner.lineKey].days;
    var me = 'L' + allLinesData[CURRENT_LINE].displayNum, them = 'L' + activePartner.displayNum;
    var plan = buildAutoSwapPlan(opt, st.fromIdx, st.toIdx, st.meFirst, st.keepEven);
    st.plan = plan;
    var panel = document.getElementById('autoSwapPanel');
    if (!panel) { panel = document.createElement('div'); panel.id = 'autoSwapPanel'; document.body.appendChild(panel); }
    var h = '<h3 style="margin:0 0 6px; color:#7c3aed;">&#9889; Auto-Swap: ' + me + ' with ' + them + ' (' + allLinesData[CURRENT_LINE].lineDesc + ')</h3>';
    h += '<div style="background:#fff3cd; border:1px solid #f0ad4e; border-radius:6px; padding:6px 10px; font-size:12px; margin-bottom:8px;"><b>Note:</b> ' + AUTO_SWAP_CAVEAT + '</div>';
    h += '<div style="font-weight:bold; margin:6px 0 4px;">1. Pick the swap</div>';
    st.opts.forEach(function (o, i) {
        var name = o.type === '57' ? '5 On / 7 Off (trade 2-day blocks)' : o.type === '57-3' ? '5 On / 7 Off (trade 3-day blocks)' : '2-Day Pickup';
        var youWork = asWork(mine).filter(function (x) { return o.give.indexOf(x) === -1; }).concat(o.take).sort(function (a, b) { return a - b; });
        var desc = o.type !== '2d'
            ? 'Every cycle you work their days ' + o.take.map(function (x) { return x + 1; }).join(',') + ' and they work your days ' + o.give.map(function (x) { return x + 1; }).join(',') + '. You end up working days ' + youWork.map(function (x) { return x + 1; }).join(',') + '.'
            : 'Your 2-day week and their 2-day week sit side by side. Cycles take turns: one cycle you work all 4 days (' + asRuns(o.give.concat(o.take))[0].map(function (x) { return x + 1; }).join(',') + ') and they are off, the next cycle they work all 4 and you are off.';
        h += '<label style="display:block; border:2px solid ' + (i === st.sel ? '#7c3aed' : '#ddd') + '; border-radius:8px; padding:6px 8px; margin-bottom:6px; cursor:pointer;">' +
            '<input type="radio" name="asOpt" ' + (i === st.sel ? 'checked' : '') + ' onchange="autoSwapState.sel=' + i + '; renderAutoSwapPanel();"> <b>' + name + '</b> <span style="font-size:12px; color:#555;">' + desc + '</span>' +
            '<div style="margin-top:4px; font-size:11px;">' + me + ' (you): red = days you give</div>' + asPatternStrip(mine, o.give, '#e11d48') +
            '<div style="margin-top:2px; font-size:11px;">' + them + ': purple = days you pick up</div>' + asPatternStrip(theirs, o.take, '#7c3aed') + '</label>';
    });
    if (opt.type === '2d') {
        h += '<div style="font-weight:bold; margin:8px 0 4px;">2. Who works all 4 days first?</div>' +
            '<label><input type="radio" name="asFirst" ' + (st.meFirst ? 'checked' : '') + ' onchange="autoSwapState.meFirst=true; renderAutoSwapPanel();"> Me (' + me + ') on cycle 1</label> &nbsp; ' +
            '<label><input type="radio" name="asFirst" ' + (!st.meFirst ? 'checked' : '') + ' onchange="autoSwapState.meFirst=false; renderAutoSwapPanel();"> ' + them + ' on cycle 1</label>' +
            '<div style="margin-top:4px;"><label><input type="checkbox" ' + (st.keepEven ? 'checked' : '') + ' onchange="autoSwapState.keepEven=this.checked; renderAutoSwapPanel();"> Keep it even (drop the last cycle if one of you would end up ahead)</label></div>';
    }
    h += '<div style="font-weight:bold; margin:8px 0 4px;">' + (opt.type === '2d' ? '3' : '2') + '. Dates (whole bid year by default; you can also UNDO later)</div>' +
        'From <input type="date" id="asFrom" value="' + asIso(st.fromIdx) + '" min="' + asIso(0) + '" max="' + asIso(asTotalDays() - 1) + '" onchange="asSetRange()"> ' +
        'to <input type="date" id="asTo" value="' + asIso(st.toIdx) + '" min="' + asIso(0) + '" max="' + asIso(asTotalDays() - 1) + '" onchange="asSetRange()">';
    var net = plan.taken - plan.given;
    h += '<div style="background:#f3f4f6; border-radius:6px; padding:8px 10px; margin-top:10px; font-size:13px;">' +
        '<b>Preview:</b> ' + plan.applied.length + ' cycles. You pick up <b>' + plan.taken + '</b> days and give <b>' + plan.given + '</b> days (net ' + (net > 0 ? '+' : '') + net + ').' +
        (plan.trimmed ? '<br>Dropped cycle ' + plan.trimmed.cycle + ' to keep it even.' : '') +
        (plan.skipped.length ? '<br><span style="color:#b45309;">' + plan.skipped.length + ' cycle(s) skipped:</span><ul style="margin:4px 0 0 18px; max-height:90px; overflow:auto; font-size:12px;">' +
            plan.skipped.map(function (s) { return '<li>Cycle ' + s.cycle + ' (starts ' + asNice(s.from) + '): ' + myLifeEsc(s.why) + '</li>'; }).join('') + '</ul>' : '') +
        '</div>';
    h += '<div style="margin-top:10px; text-align:right;">' +
        '<button onclick="closeAutoSwap()" style="background:#e5e7eb; color:#111; padding:7px 16px; border:none; border-radius:6px; font-weight:bold; cursor:pointer;">Cancel</button> ' +
        '<button onclick="applyAutoSwap()" ' + (plan.applied.length ? '' : 'disabled') + ' style="background:#7c3aed; color:#fff; padding:7px 16px; border:none; border-radius:6px; font-weight:bold; cursor:pointer;">&#9889; Apply ' + plan.applied.length + ' cycles</button></div>';
    panel.innerHTML = h;
    panel.style.display = 'block';
}

function asIso(idx) {
    var d = new Date(Date.UTC(CURRENT_BID_YEAR, 3, 1) + idx * 86400000);
    return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}

function asSetRange() {
    var f = document.getElementById('asFrom').value, t = document.getElementById('asTo').value;
    if (f) autoSwapState.fromIdx = Math.max(0, asDayIndex(f.split('-').map(Number).join('-')));
    if (t) autoSwapState.toIdx = Math.min(asTotalDays() - 1, asDayIndex(t.split('-').map(Number).join('-')));
    if (autoSwapState.toIdx < autoSwapState.fromIdx) autoSwapState.toIdx = autoSwapState.fromIdx;
    renderAutoSwapPanel();
}

function closeAutoSwap() {
    var p = document.getElementById('autoSwapPanel');
    if (p) p.style.display = 'none';
}

function applyAutoSwap() {
    var st = autoSwapState, plan = st && st.plan;
    if (!plan || !plan.applied.length || !activePartner) return;
    saveToUndo();   // one UNDO removes the whole Auto-Swap
    var days = 0;
    plan.applied.forEach(function (a) {
        a.take.forEach(function (x) {
            var ds = asDateOf(x), cell = mainCellFor(ds);
            if (!cell) return;
            activePartner.swaps[ds] = { dir: 'receive', mainDate: ds, mainBefore: cell.textContent.trim(), shift: plan.theirCodes[x] };
            cell.textContent = 'SW-' + plan.theirCodes[x];
            updateCellColor(cell);
            days++;
        });
        a.give.forEach(function (x) {
            var ds = asDateOf(x), cell = mainCellFor(ds);
            if (!cell) return;
            var mineNow = cell.textContent.trim();
            activePartner.swaps[ds] = { dir: 'give', mainDate: ds, mainBefore: mineNow, shift: baseShift(mineNow) };
            cell.textContent = 'SW-OFF';
            updateCellColor(cell);
            days++;
        });
    });
    closeAutoSwap();
    refreshPartnerViews();
    showPlanToast('Auto-Swap done: ' + plan.applied.length + ' cycles, ' + days + ' days swapped with L' + activePartner.displayNum + '. UNDO takes it all back; drag any day back to undo just that day.');
}

// ---- partner's copy: everything planned for this partner, saved from THEIR side ----
function savePartnerCopy() {
    if (!activePartner) return;
    var P = activePartner;
    var sw = P.swaps || {};
    var pEd = P.edits || {};
    var myX = crossSwaps.filter(function (x) { return x.from === P.lineKey || x.to === P.lineKey; });
    if (!Object.keys(sw).length && !Object.keys(pEd).length && !myX.length) { alert('Make swaps or trades with this partner, or changes on their line, first.'); return; }
    var days = {}, inverse = {};
    Object.keys(pEd).forEach(function (d) { days[d] = pEd[d]; });   // changes you planned on their line
    Object.keys(sw).forEach(function (pDate) {
        var r = sw[pDate];
        var theirOrig = lineCodeOn(P.lineKey, pDate);
        if (r.dir === 'receive') {
            days[pDate] = 'SW-OFF';
            inverse[r.mainDate] = { dir: 'give', mainDate: pDate, mainBefore: theirOrig, shift: r.shift };
        } else {
            days[pDate] = 'SW-' + r.shift;
            inverse[r.mainDate] = { dir: 'receive', mainDate: pDate, mainBefore: theirOrig, shift: r.shift };
        }
    });
    // their trades with your other partner lines become swaps with those lines in their file
    var others = {};
    myX.forEach(function (x) {
        var otherKey = x.from === P.lineKey ? x.to : x.from;
        var before = lineCodeOn(P.lineKey, x.date);
        if (!others[otherKey]) others[otherKey] = {};
        if (x.from === P.lineKey) {
            days[x.date] = 'SW-OFF';
            others[otherKey][x.date] = { dir: 'give', mainDate: x.date, mainBefore: before, shift: x.shift };
        } else {
            days[x.date] = 'SW-' + x.shift;
            others[otherKey][x.date] = { dir: 'receive', mainDate: x.date, mainBefore: before, shift: x.shift };
        }
    });
    var partners = [{ lineKey: CURRENT_LINE, swaps: inverse, show: true }];
    Object.keys(others).forEach(function (k) { partners.push({ lineKey: k, swaps: others[k], show: partners.length < 3 }); });
    // trades among the other lines in their file (you included) come along as trades between partner lines
    var inFile = {};
    partners.forEach(function (pp) { inFile[pp.lineKey] = true; });
    var xs = [];
    swapPartners.forEach(function (q) {
        if (q === P || !inFile[q.lineKey]) return;
        Object.keys(q.swaps || {}).forEach(function (d) {
            var r = q.swaps[d];
            if (r.mainDate !== d) return;
            xs.push(r.dir === 'give' ? { from: CURRENT_LINE, to: q.lineKey, date: d, shift: r.shift } : { from: q.lineKey, to: CURRENT_LINE, date: d, shift: r.shift });
        });
    });
    crossSwaps.forEach(function (x) {
        if (x.from === P.lineKey || x.to === P.lineKey) return;
        if (inFile[x.from] && inFile[x.to]) xs.push({ from: x.from, to: x.to, date: x.date, shift: x.shift });
    });
    var plan = {
        app: PLAN_APP, version: 1, bidYear: CURRENT_BID_YEAR, line: P.lineKey,
        savedAt: new Date().toISOString(), madeBy: CURRENT_LINE,
        days: days, marks: {}, partners: partners, crossSwaps: xs, activePartner: CURRENT_LINE
    };
    var name = 'YourEdit_Line' + P.lineKey + '_' + CURRENT_BID_YEAR + '-' + (CURRENT_BID_YEAR + 1) + '_from_Line' + CURRENT_LINE + '.json';
    var blob = new Blob([JSON.stringify(plan, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
    showPlanToast('Saved ' + name + '. Send it to L' + P.displayNum + ': they open it with OPEN in their Your Edit.');
}

// ---- opened from the Compare grid: add the partner and open Auto-Swap ----
window.addEventListener('DOMContentLoaded', function () {
    var raw = null;
    try { raw = sessionStorage.getItem('yourEditAutoSwap'); } catch (e) {}
    if (!raw) return;
    var req = null;
    try { req = JSON.parse(raw); } catch (e) {}
    if (!req || req.line !== CURRENT_LINE || !allLinesData[req.partner]) return;
    try { sessionStorage.removeItem('yourEditAutoSwap'); } catch (e) {}
    setTimeout(function () {
        document.getElementById('compareLineSelect').value = req.partner;
        addSwapPartner();
        openAutoSwap(req.type, req.partner);
    }, 50);
});
</script>
</body>
</html>`;

        return html;
    }

    function exportYearOverviewHTML(lineNbr) {
        const html = buildYearOverviewHTML(lineNbr);
        if (!html) return;
        // Create blob URL and open in same tab (no popup issues)
        const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
        const blobUrl = URL.createObjectURL(blob);

        // Navigate in same tab - use location.href for reliable history
        window.location.href = blobUrl;
    }

    function exportCurrentYearOverviewHTML() {
        if (currentCalendarLine) {
            exportYearOverviewHTML(currentCalendarLine);
        }
    }

    function printCurrentLineSummary() {
        if (currentCalendarLine) {
            printBidSummary(currentCalendarLine);
        }
    }

    function toggleCalendarView() {
        const gridView = document.getElementById('calendarGrid');
        const traditionalView = document.getElementById('traditionalView');

        if (gridView.style.display === 'none') {
            // Switch to grid view
            gridView.style.display = 'grid';
            traditionalView.style.display = 'none';
        } else {
            // Switch to traditional view
            gridView.style.display = 'none';
            traditionalView.style.display = 'block';
            buildTraditionalView();
        }
    }

    function buildTraditionalView() {
        if (!currentCalendarLine) return;

        const calData = ALL_LINES_CALENDAR[currentCalendarLine];
        if (!calData) return;

        const traditionalView = document.getElementById('traditionalView');
        traditionalView.innerHTML = '';

        // Get dynamic bid year
        const bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;

        // Add date range header
        const headerDiv = document.createElement('div');
        headerDiv.style.textAlign = 'center';
        headerDiv.style.fontSize = '14px';
        headerDiv.style.fontWeight = 'bold';
        headerDiv.style.marginBottom = '10px';
        headerDiv.style.color = '#e94560';
        headerDiv.textContent = `April ${bidYear} - March ${bidYear + 1}`;
        traditionalView.appendChild(headerDiv);

        const months = [
            { name: 'APRIL', year: bidYear, month: 3 },
            { name: 'MAY', year: bidYear, month: 4 },
            { name: 'JUNE', year: bidYear, month: 5 },
            { name: 'JULY', year: bidYear, month: 6 },
            { name: 'AUGUST', year: bidYear, month: 7 },
            { name: 'SEPTEMBER', year: bidYear, month: 8 },
            { name: 'OCTOBER', year: bidYear, month: 9 },
            { name: 'NOVEMBER', year: bidYear, month: 10 },
            { name: 'DECEMBER', year: bidYear, month: 11 },
            { name: 'JANUARY', year: bidYear + 1, month: 0 },
            { name: 'FEBRUARY', year: bidYear + 1, month: 1 },
            { name: 'MARCH', year: bidYear + 1, month: 2 }
        ];

        // Each month - ALWAYS 31 COLUMNS
        months.forEach(m => {
            const lastDay = new Date(m.year, m.month + 1, 0);
            const daysInMonth = lastDay.getDate();

            // Create month row container
            const monthRow = document.createElement('div');
            monthRow.className = 'traditional-month-row';
            monthRow.style.marginBottom = '3px';

            // Left month label
            const leftLabel = document.createElement('div');
            leftLabel.className = 'traditional-month-label';
            leftLabel.textContent = m.name;
            monthRow.appendChild(leftLabel);

            // Month data container
            const monthData = document.createElement('div');
            monthData.className = 'traditional-month-data';

            // Row 1: Numbers 1-31 (ALWAYS 31 cells)
            const topNumbersRow = document.createElement('div');
            topNumbersRow.className = 'traditional-row';
            for (let day = 1; day <= 31; day++) {
                const cell = document.createElement('div');
                cell.className = 'traditional-day-cell header';
                cell.textContent = day;
                topNumbersRow.appendChild(cell);
            }
            monthData.appendChild(topNumbersRow);

            // Row 2: Day of week (31 cells, blank after month ends)
            const dowRow = document.createElement('div');
            dowRow.className = 'traditional-row';
            const dayNames = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
            for (let day = 1; day <= 31; day++) {
                const cell = document.createElement('div');
                cell.className = 'traditional-day-cell dow';
                if (day <= daysInMonth) {
                    const date = new Date(m.year, m.month, day);
                    const dow = date.getDay();
                    cell.textContent = dayNames[dow];
                } else {
                    // Beyond end of month - leave blank but visible
                    cell.style.background = '#1a1a2e';
                }
                dowRow.appendChild(cell);
            }
            monthData.appendChild(dowRow);

            // Row 3: Schedule data (31 cells, blank after month ends)
            const scheduleRow = document.createElement('div');
            scheduleRow.className = 'traditional-row';
            for (let day = 1; day <= 31; day++) {
                const cell = document.createElement('div');
                cell.className = 'traditional-day-cell';

                if (day <= daysInMonth) {
                    const dateKey = `${m.year}-${m.month + 1}-${day}`;
                    const dayData = calData.days[dateKey] || { s: '--', b: 0 };
                    const holiday = HOLIDAYS[dateKey];
                    const isBalanceDay = dayData.b === 1;

                    // Apply colors
                    let bgColor = '#FFFFFF';
                    let textColor = '#000';
                    const isOffDay = (dayData.s === '--' || dayData.s === '-' || !dayData.s);

                    if (isBalanceDay) {
                        bgColor = '#FF0000';
                        textColor = '#FFFFFF';
                    } else if (!isOffDay) {
                        bgColor = '#FFC000';
                        textColor = '#000';
                    }

                    if (isOffDay && !isBalanceDay) {
                        cell.classList.add('off-day');
                    }

                    if (holiday) {
                        cell.style.border = '2px solid #e94560';
                    }

                    if (dayData.b === 2) { bgColor = LYB_BG; textColor = '#FFFFFF'; cell.title = 'Leap Year Balance day off'; }
                    cell.style.background = bgColor;
                    cell.style.color = textColor;
                    cell.textContent = dayData.b === 2 ? 'LYB' : dayData.s;
                } else {
                    // Beyond end of month - leave blank but visible
                    cell.style.background = '#1a1a2e';
                }

                scheduleRow.appendChild(cell);
            }
            monthData.appendChild(scheduleRow);

            monthRow.appendChild(monthData);

            traditionalView.appendChild(monthRow);
        });
    }

    function copyCalendarLink() {
        if (!currentCalendarLine) return;

        // Get the current page URL without parameters
        const baseUrl = window.location.origin + window.location.pathname;
        const shareUrl = `${baseUrl}?line=${currentCalendarLine}`;

        // Copy to clipboard
        navigator.clipboard.writeText(shareUrl).then(() => {
            // Show visual feedback
            const btn = event.target;
            const originalText = btn.textContent;
            btn.textContent = '✓ Copied!';
            btn.style.background = '#4ecca3';

            setTimeout(() => {
                btn.textContent = originalText;
                btn.style.background = '';
            }, 2000);
        }).catch(err => {
            // Fallback for older browsers
            const textarea = document.createElement('textarea');
            textarea.value = shareUrl;
            textarea.style.position = 'fixed';
            textarea.style.opacity = '0';
            document.body.appendChild(textarea);
            textarea.select();
            document.execCommand('copy');
            document.body.removeChild(textarea);

            alert('Link copied: ' + shareUrl);
        });
    }

    function printCalendar() {
        const title = document.getElementById('calendarTitle').textContent;
        const gridView = document.getElementById('calendarGrid');
        const traditionalView = document.getElementById('traditionalView');

        // Check which view is active
        const isTraditionalView = traditionalView.style.display !== 'none';
        const contentHtml = isTraditionalView ? traditionalView.innerHTML : gridView.innerHTML;
        const viewClass = isTraditionalView ? 'traditional-view' : 'calendar-grid';

        const printWindow = window.open('', '_blank');
        printWindow.document.write(`
            <!DOCTYPE html>
            <html>
            <head>
                <title>${title}</title>
                <style>
                    * { box-sizing: border-box; margin: 0; padding: 0; }
                    html, body {
                        height: 100%;
                        width: 100%;
                    }
                    body {
                        font-family: Arial, sans-serif;
                        padding: 3px;
                        display: flex;
                        flex-direction: column;
                        -webkit-print-color-adjust: exact !important;
                        print-color-adjust: exact !important;
                        color-adjust: exact !important;
                    }
                    h3 {
                        font-size: 16px;
                        margin-bottom: 6px;
                        flex-shrink: 0;
                    }
                    .calendar-grid {
                        display: grid;
                        grid-template-columns: repeat(3, 1fr);
                        grid-template-rows: repeat(4, 1fr);
                        gap: 5px;
                        flex: 1;
                        height: 100%;
                    }
                    .month-block {
                        background: #f5f5f5;
                        border: 1px solid #999;
                        padding: 4px;
                        border-radius: 3px;
                        display: flex;
                        flex-direction: column;
                        height: 100%;
                        -webkit-print-color-adjust: exact !important;
                        print-color-adjust: exact !important;
                    }
                    .month-title {
                        font-weight: bold;
                        text-align: center;
                        margin-bottom: 2px;
                        font-size: 11px;
                        flex-shrink: 0;
                    }
                    .month-header {
                        display: grid;
                        grid-template-columns: repeat(7, 1fr);
                        gap: 1px;
                        margin-bottom: 2px;
                        flex-shrink: 0;
                    }
                    .month-header span {
                        text-align: center;
                        font-size: 8px;
                        color: #666;
                        font-weight: bold;
                    }
                    .month-days {
                        display: grid;
                        grid-template-columns: repeat(7, 1fr);
                        gap: 1px;
                        flex: 1;
                    }
                    .cal-day {
                        display: flex;
                        flex-direction: column;
                        align-items: center;
                        justify-content: center;
                        border-radius: 2px;
                        border: 1px solid #ccc;
                        position: relative;
                        -webkit-print-color-adjust: exact !important;
                        print-color-adjust: exact !important;
                    }
                    .cal-day.empty { background: transparent; border: none; }
                    .cal-day .day-num { font-size: 7px; opacity: 0.7; }
                    .cal-day .shift-code { font-weight: bold; font-size: 8px; }
                    .cal-day.holiday { border: 2px solid #e94560 !important; }
                    .cal-day .holiday-tag {
                        position: absolute;
                        bottom: 0;
                        font-size: 5px;
                        font-weight: bold;
                        color: #e94560;
                        background: rgba(255,255,255,0.8);
                        padding: 0 1px;
                    }
                    .calendar-legend {
                        display: flex;
                        flex-wrap: wrap;
                        gap: 8px;
                        margin-top: 8px;
                        padding: 6px;
                        background: #f5f5f5;
                        border: 1px solid #999;
                        border-radius: 4px;
                        justify-content: center;
                    }
                    .calendar-legend-item {
                        font-size: 8px;
                        padding: 2px 6px;
                        border-radius: 3px;
                        -webkit-print-color-adjust: exact !important;
                        print-color-adjust: exact !important;
                    }

                    /* Traditional View Styles */
                    .traditional-view {
                        width: 100%;
                        display: flex;
                        flex-direction: column;
                        height: 100%;
                    }
                    .traditional-view > div:first-child {
                        flex-shrink: 0;
                        text-align: center;
                        font-weight: bold;
                        margin-bottom: 5px;
                    }
                    .traditional-month-row {
                        display: flex;
                        margin-bottom: 0px;
                        flex: 1;
                        page-break-inside: avoid;
                    }
                    .traditional-month-label {
                        width: 50px;
                        font-weight: bold;
                        color: #000;
                        text-align: center;
                        flex-shrink: 0;
                        font-size: 8px;
                    }
                    .traditional-month-data {
                        flex: 1;
                        display: flex;
                        flex-direction: column;
                        gap: 0px;
                        min-width: 0;
                    }
                    .traditional-row {
                        display: grid;
                        grid-template-columns: repeat(31, 1fr);
                        gap: 0px;
                        width: 100%;
                    }
                    .traditional-day-cell {
                        height: 11px;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        font-size: 9px;
                        border: 0.5px solid #666;
                        position: relative;
                        -webkit-print-color-adjust: exact !important;
                        print-color-adjust: exact !important;
                        box-sizing: border-box;
                    }
                    .traditional-day-cell.header {
                        background: #ddd;
                        font-weight: bold;
                        font-size: 9px;
                    }
                    .traditional-day-cell.dow {
                        background: #eee;
                        font-size: 8px;
                    }
                    .traditional-day-cell.notes {
                        background: #ffffff;
                        border: 1px solid #666;
                        min-height: 11px;
                    }
                    .traditional-day-cell.off-day::after {
                        content: '';
                        position: absolute;
                        top: 2px;
                        right: 2px;
                        width: 3px;
                        height: 3px;
                        background: #00DD00;
                        border-radius: 50%;
                        border: 1px solid #00AA00;
                        -webkit-print-color-adjust: exact !important;
                        print-color-adjust: exact !important;
                    }

                    @page {
                        size: landscape;
                        margin: 0.15in;
                    }
                    @media print {
                        body { padding: 0px; }
                        .calendar-grid {
                            gap: 5px;
                            grid-template-columns: repeat(3, 1fr);
                        }
                        .month-block { padding: 4px; }
                        .cal-day { min-height: 18px; }
                    }
                </style>
            </head>
            <body>
                <h3>${title}</h3>
                <div class="${viewClass}">${contentHtml}</div>
            </body>
            </html>
        `);
        printWindow.document.close();
        setTimeout(function() {
            printWindow.print();
        }, 300);
    }

    function clearAll() {
        if (!isAdmin) return;
        if (confirm('Clear all assignments? This cannot be undone.')) {
            assignments = {};
            saveLocal();
            saveToCloud();
            renderAll();
        }
    }

    // =====================================================
    // ASCENT EXPORT FUNCTIONS - Full 365-Day Format
    // Names loaded from LOCAL file only (never stored on web)
    // =====================================================
    
    // Employee mapping loaded from local CSV at export time
    let employeeData = {};
    let ascentExportData = [];

    // Shift code translation: Polish Bid code -> ASCENT format
    // Pattern: [Letter][Hour][Hour][Desk] -> [StartTime]-[EndTime]@[Desk]
    // Relief: XXX/XX -> 0900R2100 (placeholder that can be assigned anything)
    function translateShiftCode(code) {
        if (!code || code === '--' || code === '-') return 'OFF';
        
        // Relief lines - use R format (placeholder)
        if (code === 'XXX' || code === 'XX') {
            const pad = h => String(h % 24).padStart(2, '0');
            return pad(RELIEF_START_HOUR) + '00R' + pad(RELIEF_START_HOUR + 12) + '00';   // 0900R2100
        }
        
        // Parse the code: E05A, A06M, P12B, M18M, and multi-letter desks like P12ATL, P13DVT
        const match = code.match(/^([A-Z])(\d{2})([A-Z]+)$/);
        if (!match) return 'OFF';
        
        const [, prefix, hourStr, desk] = match;
        const startHour = parseInt(hourStr);
        
        // Determine end time (all 12-hour shifts)
        const endHour = (startHour + 12) % 24;
        
        // Format times as HHMM
        const startStr = String(startHour).padStart(2, '0') + '00';
        const endStr = String(endHour).padStart(2, '0') + '00';
        
        return `${startStr}-${endStr}@${ascentDeskCodes[desk] || desk}`;
    }

    // ---- ASCENT codes for multi-letter desks (ATL, DVT, ...) - editable, saved per bid year ----
    let ascentDeskCodes = {};

    function ascentDeskCodesPath() {
        return (typeof BidYearIntegration !== 'undefined')
            ? BidYearIntegration.getFirebaseDataPath('ascentDeskCodes')
            : '/ascentDeskCodes.json';
    }

    // Desks in this year's patterns whose code ends in more than one letter, e.g. P12ATL -> ATL
    function getMultiLetterDesks() {
        const found = {};
        (window.ANNUAL_BID || ANNUAL_BID || []).forEach(line => {
            (line.days || []).forEach(code => {
                const m = /^[A-Z](\d{2})([A-Z]{2,})$/.exec(code || '');
                if (m) found[m[2]] = code;
            });
        });
        return found; // { ATL: 'P12ATL', DVT: 'P13DVT' }
    }

    async function loadAscentDeskCodes() {
        try {
            const r = await fetch(`${FIREBASE_URL}${ascentDeskCodesPath()}`);
            const data = r.ok ? await r.json() : null;
            ascentDeskCodes = (data && typeof data === 'object') ? data : {};
        } catch (e) {
            ascentDeskCodes = {};
        }
        renderAscentDeskCodes();
    }

    function renderAscentDeskCodes() {
        const box = document.getElementById('ascentDeskCodesBox');
        const list = document.getElementById('ascentDeskCodes');
        if (!box || !list) return;
        const desks = getMultiLetterDesks();
        const names = Object.keys(desks).sort();
        box.style.display = names.length ? 'block' : 'none';
        list.innerHTML = names.map(d => {
            const hr = parseInt(desks[d].slice(1, 3), 10);
            const shift = String(hr).padStart(2, '0') + '00-' + String((hr + 12) % 24).padStart(2, '0') + '00';
            const val = ascentDeskCodes[d] || d;
            return `<div style="display:flex; align-items:center; gap:8px; margin-bottom:6px; font-size:12px; color:#ccc;">
                <span style="min-width:70px; color:#4ecca3; font-weight:bold;">${desks[d]}</span>
                <span>${shift}@</span>
                <input type="text" value="${val}" maxlength="8" data-desk="${d}"
                    onchange="saveAscentDeskCode('${d}', this.value)"
                    style="width:80px; padding:4px 6px; background:#0f3460; color:#fff; border:1px solid #4ecca3; border-radius:4px; text-transform:uppercase;">
                <span id="ascentDeskStatus_${d}" style="color:#888; font-size:11px;">${ascentDeskCodes[d] ? 'custom' : 'default'}</span>
            </div>`;
        }).join('');
    }

    async function saveAscentDeskCode(desk, value) {
        const clean = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!clean || clean === desk) delete ascentDeskCodes[desk];
        else ascentDeskCodes[desk] = clean;
        const status = document.getElementById('ascentDeskStatus_' + desk);
        try {
            const r = await fetch(`${FIREBASE_URL}${ascentDeskCodesPath()}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(ascentDeskCodes)
            });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            renderAscentDeskCodes();
            const s2 = document.getElementById('ascentDeskStatus_' + desk);
            if (s2) { s2.textContent = 'saved - click Generate Preview again'; s2.style.color = '#4ecca3'; }
        } catch (e) {
            if (status) { status.textContent = 'NOT saved (' + e.message + ') - used for this export only'; status.style.color = '#e94560'; }
        }
    }

    // Generate all dates for current bid year (Apr 1 to Mar 31)
    function generateDateRange() {
        const dates = [];
        const bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;
        const startDate = new Date(bidYear, 3, 1); // April 1 of bid year
        const endDate = new Date(bidYear + 1, 2, 31); // March 31 of following year
        
        let current = new Date(startDate);
        while (current <= endDate) {
            dates.push(new Date(current));
            current.setDate(current.getDate() + 1);
        }
        return dates;
    }

    // Format date as "D-Mon-YY" (e.g., "1-Apr-26")
    function formatDateHeader(date) {
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const day = date.getDate();
        const month = months[date.getMonth()];
        const year = String(date.getFullYear()).slice(-2);
        return `${day}-${month}-${year}`;
    }

    // Calculate which pattern day (0-11) a given date falls on
    // April 1 of bid year is pattern day 1 (index 0)
    function getPatternDayIndex(date) {
        const bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;
        const startDate = new Date(bidYear, 3, 1); // April 1 of bid year
        const diffTime = date.getTime() - startDate.getTime();
        const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));
        return diffDays % 12;
    }

    // Get shift for a given line and date
    function getShiftForDate(lineData, date) {
        const lineNbr = lineData.lineNbr;
        // Leap Year Balance day off goes to ASCENT as a plain OFF
        if (isLeapDay(lineNbr, date.getFullYear() + '-' + (date.getMonth() + 1) + '-' + date.getDate())) return 'OFF';
        
        // Check for May overrides first
        if (typeof MAY_OVERRIDES !== 'undefined' && MAY_OVERRIDES[lineNbr]) {
            const year = date.getFullYear();
            const month = date.getMonth() + 1;
            const day = date.getDate();
            const dateKey = `${year}-${month}-${day}`;
            
            if (MAY_OVERRIDES[lineNbr][dateKey]) {
                const overrideShift = MAY_OVERRIDES[lineNbr][dateKey];
                // Translate the override shift code to ASCENT format
                return translateShiftCode(overrideShift);
            }
        }
        
        // No override, use regular pattern (with seasonal desk rule, same as the calendar)
        const patternIndex = getPatternDayIndex(date);
        let shiftCode = lineData.days[patternIndex];
        if (typeof applySeasonalDesk === 'function') {
            shiftCode = applySeasonalDesk(shiftCode, `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`);
        }
        return translateShiftCode(shiftCode);
    }
    
    function showAscentExport() {
        if (!isAdmin) return;
        document.getElementById('ascentExportModal').classList.add('show');
        // Reset state
        employeeData = {};
        ascentExportData = [];
        document.getElementById('employeeParseStatus').textContent = '';
        document.getElementById('generateExportBtn').disabled = true;
        document.getElementById('generateExportBtn').style.background = '#888';
        document.getElementById('downloadExportBtn').disabled = true;
        document.getElementById('downloadExportBtn').style.background = '#888';
        document.getElementById('ascentExportPreview').style.display = 'none';
        const oldPaste = document.getElementById('employeeDataPaste'); // removed from page; guard
        if (oldPaste) oldPaste.value = '';
        loadAscentDeskCodes();
    }
    
    function hideAscentExport() {
        document.getElementById('ascentExportModal').classList.remove('show');
    }
    
    function loadAscentJson(event) {
        const file = event.target.files[0];
        if (!file) return;
        
        const statusEl = document.getElementById('employeeParseStatus');
        statusEl.textContent = 'Loading...';
        statusEl.style.color = '#f39c12';
        
        const reader = new FileReader();
        reader.onload = function(e) {
            try {
                const jsonData = JSON.parse(e.target.result);
                
                if (!jsonData.data || !Array.isArray(jsonData.data)) {
                    throw new Error('Invalid JSON format - expected seniority_work file');
                }
                
                employeeData = {};
                let count = 0;
                let missingWorkerIdCount = 0;
                
                jsonData.data.forEach(person => {
                    if (person.abbreviated && person.fullName) {
                        // Determine worker type from title
                        let workerType = 'FS';
                        if (person.title) {
                            const title = person.title.toUpperCase().replace('-', '');
                            if (['SSOM', 'SOM', 'SOMQA', 'FS', 'SFSI', 'SFSD', 'LCD', 'AFS'].includes(title)) {
                                workerType = title;
                            } else if (title.includes('SOM')) {
                                workerType = 'SOM';
                            } else if (title.includes('SSOM')) {
                                workerType = 'SSOM';
                            }
                        }
                        
                        employeeData[person.abbreviated] = {
                            name: person.fullName,
                            workerId: person.workerId || '',
                            workerType: workerType,
                            hireType: 'Full Time'
                        };
                        count++;
                        
                        if (!person.workerId) {
                            missingWorkerIdCount++;
                        }
                    }
                });
                
                if (count === 0) {
                    statusEl.textContent = '⚠️ No valid records found';
                    statusEl.style.color = '#e94560';
                    return;
                }
                
                let statusText = `✓ Loaded ${count} employees from ${file.name}`;
                if (missingWorkerIdCount > 0) {
                    statusText += ` (⚠️ ${missingWorkerIdCount} missing Worker IDs)`;
                    statusEl.style.color = '#f39c12';
                } else {
                    statusEl.style.color = '#4ecca3';
                }
                statusEl.textContent = statusText;
                
                // Enable generate button
                document.getElementById('generateExportBtn').disabled = false;
                document.getElementById('generateExportBtn').style.background = '#4ecca3';
                
            } catch (err) {
                statusEl.textContent = '⚠️ Error: ' + err.message;
                statusEl.style.color = '#e94560';
            }
            
            event.target.value = ''; // Reset file input
        };
        reader.readAsText(file);
    }
    
    // Helper to convert "Last, First" to "First Last" format
    function formatNameFirstLast(name) {
        if (!name || !name.includes(',')) return name;
        const parts = name.split(',').map(p => p.trim());
        if (parts.length >= 2) {
            return parts[1] + ' ' + parts[0];
        }
        return name;
    }
    
    function generateAscentExport() {
        if (Object.keys(employeeData).length === 0) {
            alert('Please load your employee data file first');
            return;
        }
        
        const dates = generateDateRange();
        ascentExportData = [];
        const unmatched = [];
        let matched = 0;
        
        // Process all assignments
        const allGroups = [
            { group: GROUP1, prefix: 'g1', groupName: 'SSOM' },
            { group: GROUP2, prefix: 'g2', groupName: 'SOM' }
        ];
        
        allGroups.forEach(({ group, prefix, groupName }) => {
            group.forEach(person => {
                const key = prefix + '-' + person.nbr;
                const lineNbr = assignments[key];
                
                if (lineNbr) {
                    const empInfo = employeeData[person.name];
                    const lineData = ANNUAL_BID.find(l => l.lineNbr === lineNbr);
                    
                    if (empInfo && lineData) {
                        matched++;
                        
                        // Generate shifts for all 365 days
                        const dailyShifts = dates.map(date => getShiftForDate(lineData, date));
                        
                        ascentExportData.push({
                            status: 'matched',
                            workerId: empInfo.workerId,
                            worker: formatNameFirstLast(empInfo.name),
                            workerType: empInfo.workerType,
                            hireType: empInfo.hireType,
                            lineNumber: lineNbr,
                            shifts: dailyShifts
                        });
                    } else if (lineData) {
                        unmatched.push(person.name);
                        ascentExportData.push({
                            status: 'unmatched',
                            workerId: '???',
                            worker: formatNameFirstLast(person.name) + ' (NOT IN FILE)',
                            workerType: groupName,
                            hireType: 'Full Time',
                            lineNumber: lineNbr,
                            shifts: dates.map(() => 'OFF')
                        });
                    }
                }
            });
        });
        
        // Sort by line number
        ascentExportData.sort((a, b) => parseInt(a.lineNumber) - parseInt(b.lineNumber));
        
        // Update stats
        document.getElementById('matchedCount').textContent = matched;
        document.getElementById('unmatchedCount').textContent = unmatched.length;
        document.getElementById('totalAssignments').textContent = ascentExportData.length;
        
        // Show unmatched warning if any
        if (unmatched.length > 0) {
            document.getElementById('unmatchedWarning').style.display = 'block';
            document.getElementById('unmatchedList').textContent = unmatched.join(', ');
        } else {
            document.getElementById('unmatchedWarning').style.display = 'none';
        }
        
        // Build preview table (show first few columns only)
        const tableBody = document.getElementById('ascentExportTable');
        tableBody.innerHTML = ascentExportData.map(row => `
            <tr style="border-bottom:1px solid #0f3460; color:${row.status === 'matched' ? '#ccc' : '#e94560'};">
                <td style="padding:5px;">${row.status === 'matched' ? '✓' : '✗'}</td>
                <td style="padding:5px;">${row.worker}</td>
                <td style="padding:5px;">${row.workerId}</td>
                <td style="padding:5px;">${row.workerType}</td>
                <td style="padding:5px;">${row.lineNumber}</td>
                <td style="padding:5px;">${row.shifts[0]}</td>
                <td style="padding:5px;">${row.shifts[1]}</td>
            </tr>
        `).join('');
        
        // Show preview
        document.getElementById('ascentExportPreview').style.display = 'block';
        
        // Enable download button
        document.getElementById('downloadExportBtn').disabled = false;
        document.getElementById('downloadExportBtn').style.background = '#2563eb';
    }
    
    function downloadAscentExport() {
        if (ascentExportData.length === 0) {
            alert('Please generate export first');
            return;
        }
        
        const dates = generateDateRange();
        const lines = [];
        
        // Helper to escape CSV fields (wrap in quotes if contains comma)
        function csvField(val) {
            if (val && (val.includes(',') || val.includes('"'))) {
                return '"' + val.replace(/"/g, '""') + '"';
            }
            return val;
        }
        
        // Header block - dynamic bid year
        const bidYearStart = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : new Date().getFullYear();
        const bidYearEnd = (bidYearStart + 1) % 100; // e.g. 28 for bid year 2027
        const bidYearStr = bidYearStart + '-' + (bidYearEnd < 10 ? '0' + bidYearEnd : bidYearEnd);
        
        lines.push('Work schedule,' + bidYearStr + 'SOM');
        lines.push('Start date,1-Apr-' + (bidYearStart % 100));
        lines.push('End date,31-Mar-' + bidYearEnd);
        lines.push('Site,ATL');
        lines.push('CDID,DL_OCC');
        lines.push('Worker types,SOM SOMQA SSOM');
        
        // Column headers
        const dateHeaders = dates.map(d => formatDateHeader(d));
        const headerRow = ['Worker ID', 'Worker', 'Worker type', 'Hire type', 'Line number', ...dateHeaders];
        lines.push(headerRow.join(','));
        
        // Data rows
        ascentExportData.forEach(row => {
            const dataRow = [
                row.workerId,
                csvField(row.worker),
                row.workerType,
                row.hireType,
                row.lineNumber,
                ...row.shifts
            ];
            lines.push(dataRow.join(','));
        });
        
        // Join with newlines
        const csv = lines.join('\n');
        
        // Generate filename with date
        const today = new Date();
        const dateStr = today.toISOString().split('T')[0];
        const filename = `polish_bid_ascent_${bidYearStr}_${dateStr}.csv`;
        
        // Download as CSV file
        const blob = new Blob([csv], { type: 'text/csv' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
    }

    // ===========================================
    // MAY SUMMARY FUNCTIONS
    // ===========================================
    
    function showMaySummary() {
        if (!isAdmin) return;
        const yr = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : new Date().getFullYear();
        const lbl = document.getElementById('maySummaryYearLabel');
        if (lbl) lbl.textContent = 'May ' + yr + ' (Bid ' + yr + '-' + (yr + 1) + ')';
        document.getElementById('maySummaryModal').classList.add('show');
    }
    
    function hideMaySummary() {
        document.getElementById('maySummaryModal').classList.remove('show');
    }
    
    function generateMaySummary() {
        // Get all May dates for current bid year (May 1-31)
        const bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;
        const mayDates = [];
        for (let day = 1; day <= 31; day++) {
            mayDates.push(new Date(bidYear, 4, day)); // Month is 0-indexed, so 4 = May
        }
        
        // Build combined data for both SSOM and SOM
        const allData = [];
        
        // Add SSOM
        GROUP1.forEach(person => {
            const key = 'g1-' + person.nbr;
            const lineNbr = assignments[key];
            if (lineNbr) {
                const lineData = ANNUAL_BID.find(l => l.lineNbr === lineNbr);
                if (lineData) {
                    const shifts = mayDates.map(date => {
                        return getMayShiftInfo(lineData, date);
                    });
                    allData.push({
                        name: person.name,
                        lineNbr: lineNbr,
                        group: 'SSOM',
                        shifts: shifts
                    });
                }
            }
        });
        
        // Add SOM
        GROUP2.forEach(person => {
            const key = 'g2-' + person.nbr;
            const lineNbr = assignments[key];
            if (lineNbr) {
                const lineData = ANNUAL_BID.find(l => l.lineNbr === lineNbr);
                if (lineData) {
                    const shifts = mayDates.map(date => {
                        return getMayShiftInfo(lineData, date);
                    });
                    allData.push({
                        name: person.name,
                        lineNbr: lineNbr,
                        group: 'SOM',
                        shifts: shifts
                    });
                }
            }
        });
        
        // Sort ALL alphabetically by name
        allData.sort((a, b) => a.name.localeCompare(b.name));
        
        // Generate single combined table
        generateMayTableCombined('maySummaryCombined', allData, mayDates);
        if (allData.length === 0) {
            const tbl = document.getElementById('maySummaryCombined');
            tbl.innerHTML += '<tbody><tr><td colspan="' + (mayDates.length + 2) + '" style="padding:20px; text-align:center; color:#f39c12; font-size:13px;">' +
                'No lines assigned yet for Bid ' + bidYear + '-' + (bidYear + 1) + '. This report fills in as people bid.</td></tr></tbody>';
        }
        
        document.getElementById('maySummaryContent').style.display = 'block';
        document.getElementById('printMaySummaryBtn').disabled = false;
        document.getElementById('printMaySummaryBtn').style.background = '#4ecca3';
        document.getElementById('printMaySummaryBtn').style.color = '#1a1a2e';
    }
    
    function getMayShiftInfo(lineData, date) {
        const lineNbr = lineData.lineNbr;
        const year = date.getFullYear();
        const month = date.getMonth() + 1;
        const day = date.getDate();
        const dateKey = `${year}-${month}-${day}`;
        
        // Check for override
        let isOverride = false;
        let shiftCode = '';
        
        if (isLeapDay(lineNbr, dateKey)) {
            shiftCode = '--';
            isOverride = true;
        } else if (typeof MAY_OVERRIDES !== 'undefined' && MAY_OVERRIDES[lineNbr] && MAY_OVERRIDES[lineNbr][dateKey]) {
            shiftCode = MAY_OVERRIDES[lineNbr][dateKey];
            isOverride = true;
        } else {
            const patternIndex = getPatternDayIndex(date);
            shiftCode = lineData.days[patternIndex];
            if (typeof applySeasonalDesk === 'function') {
                shiftCode = applySeasonalDesk(shiftCode, dateKey);
            }
        }
        
        // Translate to ASCENT display format (without @ and desk letter)
        const ascentFormat = translateShiftCodeForDisplay(shiftCode);
        
        return {
            code: ascentFormat,
            isOverride: isOverride
        };
    }
    
    // Translate shift code to ASCENT display format (0600-1800, not 0600-1800@M)
    function translateShiftCodeForDisplay(code) {
        if (!code || code === '--' || code === '-') return 'OFF';
        
        // Relief lines
        if (code === 'XXX' || code === 'XX') return 'Relief';
        
        // Parse the code: E05A, A06M, P12B, M18M, and multi-letter desks like P12ATL, P13DVT
        const match = code.match(/^([A-Z])(\d{2})([A-Z]+)$/);
        if (!match) return 'OFF';
        
        const [, prefix, hourStr, desk] = match;
        const startHour = parseInt(hourStr);
        
        // Determine end time (all 12-hour shifts)
        const endHour = (startHour + 12) % 24;
        
        // Format times as HHMM-HHMM (ASCENT display format)
        const startStr = String(startHour).padStart(2, '0') + '00';
        const endStr = String(endHour).padStart(2, '0') + '00';
        
        return `${startStr}-${endStr}`;
    }
    
    function generateMayTableCombined(tableId, data, mayDates) {
        const table = document.getElementById(tableId);
        const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        
        // Header row with dates
        let html = '<thead><tr style="color:#4ecca3; border-bottom:2px solid #4ecca3;">';
        html += '<th style="padding:5px 8px; text-align:left; position:sticky; left:0; background:#16213e; min-width:120px;">Name</th>';
        html += '<th style="padding:5px; text-align:center; min-width:40px;">Line</th>';
        
        mayDates.forEach(date => {
            const dayNum = date.getDate();
            const dayName = dayNames[date.getDay()];
            html += `<th style="padding:3px; text-align:center; min-width:70px; font-size:9px;">${String(dayNum).padStart(2,'0')}-May<br>${dayName}</th>`;
        });
        html += '</tr></thead>';
        
        // Data rows
        html += '<tbody>';
        data.forEach((row, index) => {
            const bgColor = index % 2 === 0 ? '#1a1a2e' : '#16213e';
            html += `<tr style="background:${bgColor};">`;
            html += `<td style="padding:5px 8px; color:#fff; font-weight:bold; position:sticky; left:0; background:${bgColor};">${row.name}</td>`;
            html += `<td style="padding:5px; text-align:center; color:#4ecca3;">${row.lineNbr}</td>`;
            
            row.shifts.forEach(shift => {
                const cellStyle = shift.isOverride 
                    ? 'background:#f39c12; color:#1a1a2e; font-weight:bold;' 
                    : 'color:#ccc;';
                html += `<td style="padding:3px; text-align:center; font-size:9px; ${cellStyle}">${shift.code}</td>`;
            });
            
            html += '</tr>';
        });
        html += '</tbody>';
        
        table.innerHTML = html;
    }
    
    function printMaySummary() {
        // Generate printable HTML
        const bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;
        const mayDates = [];
        for (let day = 1; day <= 31; day++) {
            mayDates.push(new Date(bidYear, 4, day));
        }
        const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        
        // Build combined data
        const allData = [];
        
        GROUP1.forEach(person => {
            const key = 'g1-' + person.nbr;
            const lineNbr = assignments[key];
            if (lineNbr) {
                const lineData = ANNUAL_BID.find(l => l.lineNbr === lineNbr);
                if (lineData) {
                    const shifts = mayDates.map(date => getMayShiftInfo(lineData, date));
                    allData.push({ name: person.name, lineNbr: lineNbr, shifts: shifts });
                }
            }
        });
        
        GROUP2.forEach(person => {
            const key = 'g2-' + person.nbr;
            const lineNbr = assignments[key];
            if (lineNbr) {
                const lineData = ANNUAL_BID.find(l => l.lineNbr === lineNbr);
                if (lineData) {
                    const shifts = mayDates.map(date => getMayShiftInfo(lineData, date));
                    allData.push({ name: person.name, lineNbr: lineNbr, shifts: shifts });
                }
            }
        });
        
        // Sort alphabetically
        allData.sort((a, b) => a.name.localeCompare(b.name));
        
        let html = `<!DOCTYPE html>
<html>
<head>
    <title>May ${bidYear} Balance Summary</title>
    <style>
        body { font-family: Arial, sans-serif; font-size: 8px; margin: 10px; }
        h1 { font-size: 14px; margin-bottom: 5px; }
        table { border-collapse: collapse; width: 100%; margin-bottom: 20px; }
        th, td { border: 1px solid #ccc; padding: 2px; text-align: center; font-size: 7px; }
        th { background: #333 !important; color: white !important; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
        .name { text-align: left; font-weight: bold; min-width: 80px; }
        .override { background: #f39c12 !important; color: #000 !important; font-weight: bold; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
        .off { color: #999; }
        @media print {
            @page { size: landscape; margin: 0.2in; }
            * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; color-adjust: exact !important; }
            th { background: #333 !important; color: white !important; }
            .override { background: #f39c12 !important; color: #000 !important; }
        }
    </style>
</head>
<body>
    <h1>May ${bidYear} Balance Summary - Polish Bid ${bidYear}-${bidYear + 1}</h1>
    <p style="font-size:8px; color:#666;">Override days highlighted in orange. Generated: ${new Date().toLocaleString()}</p>
`;
        
        // Generate combined table
        html += '<table><thead><tr>';
        html += '<th class="name">Name</th>';
        html += '<th>Line</th>';
        mayDates.forEach(date => {
            const dayName = dayNames[date.getDay()];
            html += `<th>${String(date.getDate()).padStart(2,'0')}-May<br>${dayName}</th>`;
        });
        html += '</tr></thead><tbody>';
        
        allData.forEach(row => {
            html += '<tr>';
            html += `<td class="name">${row.name}</td>`;
            html += `<td>${row.lineNbr}</td>`;
            row.shifts.forEach(shift => {
                const cellClass = shift.isOverride ? 'override' : (shift.code === 'OFF' ? 'off' : '');
                html += `<td class="${cellClass}">${shift.code}</td>`;
            });
            html += '</tr>';
        });
        
        html += '</tbody></table>';
        html += '</body></html>';
        
        const printWindow = window.open('', '_blank');
        printWindow.document.write(html);
        printWindow.document.close();
        printWindow.print();
    }
    
    // ===========================================
    // FAVORITES/WATCHLIST FUNCTIONS
    // ===========================================
    
    function loadFavorites() {
        try {
            var stored = localStorage.getItem('polishBidFavorites');
            return stored ? JSON.parse(stored) : [];
        } catch (e) {
            return [];
        }
    }
    
    function saveFavorites(favorites) {
        try {
            localStorage.setItem('polishBidFavorites', JSON.stringify(favorites));
        } catch (e) {
            console.error('Error saving favorites:', e);
        }
    }
    
    function toggleFavorite(lineNbr) {
        var favorites = loadFavorites();
        var idx = favorites.indexOf(lineNbr);
        if (idx === -1) {
            favorites.push(lineNbr);
        } else {
            favorites.splice(idx, 1);
        }
        saveFavorites(favorites);
        renderAllLines();
    }
    
    function updateFavoriteCount() {
        var favorites = loadFavorites();
        var countEl = document.getElementById('favCount');
        if (countEl) {
            countEl.textContent = favorites.length;
        }
    }
    
    function toggleFavoritesView() {
        var btn = document.getElementById('favoritesBtn');
        btn.classList.toggle('active');
        if (btn.classList.contains('active')) {
            btn.style.background = '#e94560';
            btn.innerHTML = '⭐ Show All';
        } else {
            btn.style.background = '#9d174d';
            btn.innerHTML = '⭐ Favorites (<span id="favCount">' + loadFavorites().length + '</span>)';
        }
        renderAllLines();
    }

    // ===========================================
    // CALENDAR EXPORT (ICS) FUNCTIONS
    // ===========================================
    
    function exportLineToICS(lineNbr) {
        var lineData = ANNUAL_BID.find(function(l) { return l.lineNbr === lineNbr; });
        if (!lineData) {
            alert('Line not found');
            return;
        }
        
        var calendar = ALL_LINES_CALENDAR[lineNbr];
        if (!calendar) {
            alert('Calendar data not found');
            return;
        }
        
        var bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;
        var icsContent = [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'PRODID:-//Polish Bid ' + bidYear + '-' + String(bidYear + 1).slice(-2) + '//EN',
            'CALSCALE:GREGORIAN',
            'METHOD:PUBLISH',
            'X-WR-CALNAME:Line ' + lineNbr + ' (' + lineData.lineDesc + ')'
        ];

        // Generate events for each day of the bid year
        var startDate = new Date(bidYear, 3, 1); // April 1 of bid year
        var endDate = new Date(bidYear + 1, 2, 31); // March 31 of following year
        
        var currentDate = new Date(startDate);
        while (currentDate <= endDate) {
            var dateStr = currentDate.getFullYear() + '-' + (currentDate.getMonth() + 1) + '-' + currentDate.getDate();
            var dayData = calendar.days[dateStr];
            
            if (dayData && dayData.s !== '--') {
                var shift = dayData.s;
                var hour = parseInt(shift.substring(1, 3), 10);
                if (isNaN(hour)) hour = 6;
                
                var year = currentDate.getFullYear();
                var month = String(currentDate.getMonth() + 1).padStart(2, '0');
                var day = String(currentDate.getDate()).padStart(2, '0');
                var startHour = String(hour).padStart(2, '0');
                
                var endHourNum = (hour + 12) % 24;
                var endHour = String(endHourNum).padStart(2, '0');
                
                // Handle overnight shifts - end date is next day
                var endYear = year;
                var endMonth = month;
                var endDay = day;
                if (hour + 12 >= 24) {
                    var nextDate = new Date(currentDate);
                    nextDate.setDate(nextDate.getDate() + 1);
                    endYear = nextDate.getFullYear();
                    endMonth = String(nextDate.getMonth() + 1).padStart(2, '0');
                    endDay = String(nextDate.getDate()).padStart(2, '0');
                }
                
                icsContent.push('BEGIN:VEVENT');
                icsContent.push('DTSTART:' + year + month + day + 'T' + startHour + '0000');
                icsContent.push('DTEND:' + endYear + endMonth + endDay + 'T' + endHour + '0000');
                icsContent.push('SUMMARY:' + shift);
                icsContent.push('DESCRIPTION:Line ' + lineNbr + ' - ' + lineData.lineDesc);
                icsContent.push('UID:' + year + month + day + '-line' + lineNbr + '@polishbid');
                icsContent.push('END:VEVENT');
            }
            
            currentDate.setDate(currentDate.getDate() + 1);
        }
        
        icsContent.push('END:VCALENDAR');

        var blob = new Blob([icsContent.join('\r\n')], { type: 'text/calendar' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        var displayNum = getDisplayNumber(lineNbr);
        var bidYear = (typeof BID_CONFIG !== 'undefined') ? BID_CONFIG.getBidYear() : 2026;
        a.download = 'Line_' + displayNum + '_' + lineData.lineDesc + '_' + bidYear + '-' + (bidYear + 1 - 2000) + '.ics';
        a.click();
        URL.revokeObjectURL(url);
    }
    
    function getShiftTimes(shiftCode) {
        // Parse shift code to determine times
        // Format: X##Y where X=shift type, ##=hour, Y=desk
        var hour = parseInt(shiftCode.substring(1, 3), 10);
        if (isNaN(hour)) hour = 6;
        
        var startHour = String(hour).padStart(2, '0');
        var endHour = String((hour + 12) % 24).padStart(2, '0');
        
        return {
            start: startHour + '00',
            end: endHour + '00'
        };
    }

    // ===========================================
    // PTO OVERLAY FUNCTIONS
    // ===========================================
    
    function loadPTODates() {
        try {
            var stored = localStorage.getItem('polishBidPTO');
            return stored ? JSON.parse(stored) : [];
        } catch (e) {
            return [];
        }
    }
    
    function savePTODates(dates) {
        try {
            localStorage.setItem('polishBidPTO', JSON.stringify(dates));
        } catch (e) {
            console.error('Error saving PTO dates:', e);
        }
    }
    
    function showPTOModal() {
        document.getElementById('ptoModal').classList.add('show');
        // Update date picker bounds for current bid year
        updatePTODateBounds();
        renderPTOList();
    }

    function updatePTODateBounds() {
        var bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;
        var minDate = bidYear + '-04-01';
        var maxDate = (bidYear + 1) + '-03-31';

        var startInput = document.getElementById('ptoStartDate');
        var endInput = document.getElementById('ptoEndDate');

        if (startInput) {
            startInput.min = minDate;
            startInput.max = maxDate;
        }
        if (endInput) {
            endInput.min = minDate;
            endInput.max = maxDate;
        }
    }
    
    function hidePTOModal() {
        document.getElementById('ptoModal').classList.remove('show');
    }
    
    function addPTORange() {
        var startInput = document.getElementById('ptoStartDate');
        var endInput = document.getElementById('ptoEndDate');
        
        var startDate = startInput.value;
        var endDate = endInput.value;
        
        if (!startDate || !endDate) {
            alert('Please select both start and end dates');
            return;
        }
        
        if (new Date(startDate) > new Date(endDate)) {
            alert('Start date must be before end date');
            return;
        }
        
        var ptoDates = loadPTODates();
        ptoDates.push({ start: startDate, end: endDate });
        savePTODates(ptoDates);
        
        startInput.value = '';
        endInput.value = '';
        
        renderPTOList();
    }
    
    function deletePTORange(index) {
        var ptoDates = loadPTODates();
        ptoDates.splice(index, 1);
        savePTODates(ptoDates);
        renderPTOList();
    }
    
    function clearAllPTO() {
        if (confirm('Clear all PTO dates?')) {
            savePTODates([]);
            renderPTOList();
        }
    }
    
    function renderPTOList() {
        var container = document.getElementById('ptoDatesList');
        var ptoDates = loadPTODates();
        
        if (ptoDates.length === 0) {
            container.innerHTML = '<p style="color:#888; font-size:12px;">No PTO dates added yet.</p>';
            return;
        }
        
        var html = '';
        ptoDates.forEach(function(range, idx) {
            var start = new Date(range.start);
            var end = new Date(range.end);
            var days = Math.ceil((end - start) / (1000 * 60 * 60 * 24)) + 1;
            
            html += '<div class="pto-date-item">' +
                '<div>' +
                    '<span class="pto-date-range">' + formatDateDisplay(range.start) + ' - ' + formatDateDisplay(range.end) + '</span> ' +
                    '<span class="pto-date-days">(' + days + ' day' + (days > 1 ? 's' : '') + ')</span>' +
                '</div>' +
                '<button class="pto-delete-btn" onclick="deletePTORange(' + idx + ')">✕</button>' +
            '</div>';
        });
        
        container.innerHTML = html;
    }
    
    function formatDateDisplay(dateStr) {
        var date = new Date(dateStr + 'T12:00:00');
        var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        return months[date.getMonth()] + ' ' + date.getDate() + ', ' + date.getFullYear();
    }
    
    function isPTODate(dateStr) {
        var ptoDates = loadPTODates();
        // Convert dateStr format "2026-4-15" to comparable date
        var parts = dateStr.split('-');
        var checkDate = new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
        
        for (var i = 0; i < ptoDates.length; i++) {
            var start = new Date(ptoDates[i].start);
            var end = new Date(ptoDates[i].end);
            if (checkDate >= start && checkDate <= end) {
                return true;
            }
        }
        return false;
    }
    
    function countPTOConflicts(lineNbr) {
        var calendar = ALL_LINES_CALENDAR[lineNbr];
        if (!calendar) return 0;
        
        var conflicts = 0;
        var ptoDates = loadPTODates();
        
        for (var dateStr in calendar.days) {
            var dayData = calendar.days[dateStr];
            if (dayData.s !== '--' && isPTODate(dateStr)) {
                conflicts++;
            }
        }
        
        return conflicts;
    }

    // ===========================================
    // MY LIFE CALENDAR FUNCTIONS
    // ===========================================

    const MY_LIFE_STORAGE_KEY = 'polishBidMyLife';

    function loadMyLifeDates() {
        try {
            const stored = localStorage.getItem(MY_LIFE_STORAGE_KEY);
            return stored ? JSON.parse(stored) : [];
        } catch (e) {
            return [];
        }
    }

    function saveMyLifeDates(dates) {
        try {
            localStorage.setItem(MY_LIFE_STORAGE_KEY, JSON.stringify(dates));
        } catch (e) {
            console.error('Error saving My Life dates:', e);
        }
    }

    function showMyLifeModal() {
        document.getElementById('myLifeModal').classList.add('show');
        updateMyLifeDateBounds();
        renderMyLifeList();
    }

    function hideMyLifeModal() {
        document.getElementById('myLifeModal').classList.remove('show');
    }

    function updateMyLifeDateBounds() {
        const bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;
        const minDate = `${bidYear}-04-01`;
        const maxDate = `${bidYear + 1}-03-31`;

        const dateInputs = ['myLifeDate', 'myLifeRangeStart', 'myLifeRangeEnd'];
        dateInputs.forEach(id => {
            const input = document.getElementById(id);
            if (input) {
                input.min = minDate;
                input.max = maxDate;
            }
        });
    }

    function addMyLifeDate() {
        const dateInput = document.getElementById('myLifeDate');
        const labelInput = document.getElementById('myLifeLabel');
        const priorityInput = document.getElementById('myLifePriority');

        if (!dateInput.value) {
            alert('Please select a date');
            return;
        }

        const dates = loadMyLifeDates();
        dates.push({
            type: 'single',
            date: dateInput.value,
            label: labelInput.value || 'Important Date',
            priority: priorityInput.value
        });

        saveMyLifeDates(dates);
        renderMyLifeList();

        // Clear inputs
        dateInput.value = '';
        labelInput.value = '';
        priorityInput.value = 'must';
    }

    function addMyLifeDateRange() {
        const startInput = document.getElementById('myLifeRangeStart');
        const endInput = document.getElementById('myLifeRangeEnd');
        const labelInput = document.getElementById('myLifeRangeLabel');

        if (!startInput.value || !endInput.value) {
            alert('Please select both start and end dates');
            return;
        }

        if (new Date(endInput.value) < new Date(startInput.value)) {
            alert('End date must be after start date');
            return;
        }

        const dates = loadMyLifeDates();
        dates.push({
            type: 'range',
            start: startInput.value,
            end: endInput.value,
            label: labelInput.value || 'Date Range',
            priority: 'must' // Ranges are always "must have off"
        });

        saveMyLifeDates(dates);
        renderMyLifeList();

        // Clear inputs
        startInput.value = '';
        endInput.value = '';
        labelInput.value = '';
    }

    function removeMyLifeDate(index) {
        const dates = loadMyLifeDates();
        dates.splice(index, 1);
        saveMyLifeDates(dates);
        renderMyLifeList();
    }

    function clearAllMyLifeDates() {
        if (confirm('Are you sure you want to clear all your important dates?')) {
            saveMyLifeDates([]);
            renderMyLifeList();
            document.getElementById('myLifeResults').style.display = 'none';
        }
    }

    function renderMyLifeList() {
        const container = document.getElementById('myLifeDatesList');
        const dates = loadMyLifeDates();

        if (dates.length === 0) {
            container.innerHTML = '<p style="color:#888; font-size:12px;">No important dates added yet. Add dates above to find your perfect line!</p>';
            return;
        }

        let html = '<div style="display:flex; flex-direction:column; gap:8px;">';

        dates.forEach((item, index) => {
            const priorityBadge = item.priority === 'must'
                ? '<span style="background:#e94560; color:white; padding:2px 6px; border-radius:3px; font-size:10px; margin-left:8px;">MUST</span>'
                : '<span style="background:#f0a500; color:#1a1a2e; padding:2px 6px; border-radius:3px; font-size:10px; margin-left:8px;">PREFER</span>';

            let dateDisplay;
            if (item.type === 'range') {
                dateDisplay = `${formatMyLifeDate(item.start)} - ${formatMyLifeDate(item.end)}`;
            } else {
                dateDisplay = formatMyLifeDate(item.date);
            }

            html += `
                <div style="display:flex; justify-content:space-between; align-items:center; background:#16213e; padding:8px 12px; border-radius:5px;">
                    <div>
                        <span style="color:#ec4899; font-weight:bold;">${dateDisplay}</span>
                        ${priorityBadge}
                        <span style="color:#ccc; margin-left:10px;">${item.label}</span>
                    </div>
                    <button onclick="removeMyLifeDate(${index})" style="background:#e94560; color:white; border:none; padding:4px 8px; border-radius:3px; cursor:pointer; font-size:11px;">Remove</button>
                </div>
            `;
        });

        html += '</div>';
        container.innerHTML = html;
    }

    function formatMyLifeDate(dateStr) {
        const date = new Date(dateStr + 'T00:00:00');
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        return `${days[date.getDay()]} ${months[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
    }

    function analyzeMyLifeLines() {
        const dates = loadMyLifeDates();

        if (dates.length === 0) {
            alert('Please add at least one important date first!');
            return;
        }

        // Build list of all dates to check
        const checkDates = [];
        dates.forEach(item => {
            if (item.type === 'range') {
                let current = new Date(item.start + 'T00:00:00');
                const end = new Date(item.end + 'T00:00:00');
                while (current <= end) {
                    checkDates.push({
                        dateStr: `${current.getFullYear()}-${current.getMonth() + 1}-${current.getDate()}`,
                        label: item.label,
                        priority: item.priority
                    });
                    current.setDate(current.getDate() + 1);
                }
            } else {
                const d = new Date(item.date + 'T00:00:00');
                checkDates.push({
                    dateStr: `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`,
                    label: item.label,
                    priority: item.priority
                });
            }
        });

        // Analyze each line
        const results = [];
        const favorites = loadFavorites();

        ANNUAL_BID.forEach(line => {
            const lineNbr = line.lineNbr;
            const calendar = ALL_LINES_CALENDAR[lineNbr];
            if (!calendar) return;

            let daysOff = 0;
            let daysWorking = 0;
            let mustConflicts = [];
            let preferConflicts = [];

            checkDates.forEach(check => {
                const dayData = calendar.days[check.dateStr];
                if (dayData) {
                    const isOff = dayData.s === '--' || dayData.s === '-' || !dayData.s;
                    if (isOff) {
                        daysOff++;
                    } else {
                        daysWorking++;
                        if (check.priority === 'must') {
                            mustConflicts.push({ date: check.dateStr, label: check.label, shift: dayData.s });
                        } else {
                            preferConflicts.push({ date: check.dateStr, label: check.label, shift: dayData.s });
                        }
                    }
                }
            });

            const totalDays = daysOff + daysWorking;
            const score = totalDays > 0 ? Math.round((daysOff / totalDays) * 100) : 0;
            const isPerfect = mustConflicts.length === 0;

            results.push({
                lineNbr,
                displayNum: line.lineNumber || lineNbr.split('-')[0],
                lineType: line.lineDesc,
                score,
                daysOff,
                daysWorking,
                mustConflicts,
                preferConflicts,
                isPerfect,
                isFavorite: favorites.includes(lineNbr)
            });
        });

        // Sort by score (highest first), then by must conflicts (lowest first)
        results.sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            return a.mustConflicts.length - b.mustConflicts.length;
        });

        // Store results for filtering
        window.myLifeResults = results;

        // Display results
        displayMyLifeResults(results);
    }

    // SSOM / SOM / Both - remembered on this computer
    function getMyLifeLineType() {
        try { const v = localStorage.getItem('polish_bid_mylife_type'); return v === 'SSOM' || v === 'SOM' ? v : 'ALL'; } catch (e) { return 'ALL'; }
    }
    function setMyLifeLineType(t) {
        try { localStorage.setItem('polish_bid_mylife_type', t); } catch (e) {}
        updateMyLifeTypeButtons();
        filterMyLifeResults();
    }
    function updateMyLifeTypeButtons() {
        const cur = getMyLifeLineType();
        document.querySelectorAll('#myLifeTypeBtns button').forEach(b => b.classList.toggle('on', b.getAttribute('data-type') === cur));
    }

    function displayMyLifeResults(results) {
        const container = document.getElementById('myLifeResultsList');
        const showPerfectOnly = document.getElementById('myLifeShowPerfectOnly').checked;
        const showFavoritesFirst = document.getElementById('myLifeShowFavoritesFirst').checked;
        const availEl = document.getElementById('myLifeAvailableOnly');
        const availableOnly = availEl ? availEl.checked : false;
        const lineType = getMyLifeLineType();
        const bidders = getLineToBidder();
        updateMyLifeTypeButtons();

        // The pool this person is choosing from: their kind of line, and (by default) only lines still open
        const pool = results.filter(r => (lineType === 'ALL' || r.lineType === lineType) && (!availableOnly || !bidders[r.lineNbr]));
        let filtered = showPerfectOnly ? pool.filter(r => r.isPerfect) : pool.slice();

        if (showFavoritesFirst) {
            filtered.sort((a, b) => {
                if (a.isFavorite && !b.isFavorite) return -1;
                if (!a.isFavorite && b.isFavorite) return 1;
                return b.score - a.score || a.mustConflicts.length - b.mustConflicts.length;
            });
        }

        const typeWord = lineType === 'ALL' ? '' : lineType + ' ';
        if (filtered.length === 0) {
            const tips = [];
            if (showPerfectOnly) tips.push('unchecking "Show only perfect matches"');
            if (availableOnly) tips.push('unchecking "Available lines only"');
            if (lineType !== 'ALL') tips.push('choosing "Both"');
            container.innerHTML = '<p style="color:#888; text-align:center; padding:20px;">No ' + typeWord + 'lines match.' + (tips.length ? ' Try ' + tips.join(', or ') + '.' : '') + '</p>';
            document.getElementById('myLifeResults').style.display = 'block';
            return;
        }

        // Count perfect matches in the pool being shown
        const perfectCount = pool.filter(r => r.isPerfect).length;

        let html = `<div style="margin-bottom:10px; color:#10b981; font-size:14px;">
            Found <strong>${perfectCount}</strong> perfect matches out of ${pool.length} ${availableOnly ? 'available ' : ''}${typeWord}lines
        </div>`;

        html += '<div style="display:flex; flex-direction:column; gap:6px;">';

        filtered.forEach(result => {
            const scoreColor = result.score >= 100 ? '#10b981' :
                              result.score >= 80 ? '#4ecca3' :
                              result.score >= 50 ? '#f0a500' : '#e94560';

            const favStar = result.isFavorite ? '<span style="color:#f0a500; margin-right:5px;">★</span>' : '';

            let conflictInfo = '';
            if (result.mustConflicts.length > 0) {
                conflictInfo = `<span style="color:#e94560; font-size:11px; margin-left:10px;">
                    ⚠️ ${result.mustConflicts.length} conflict${result.mustConflicts.length > 1 ? 's' : ''}:
                    ${result.mustConflicts.slice(0, 3).map(c => c.label).join(', ')}${result.mustConflicts.length > 3 ? '...' : ''}
                </span>`;
            }

            const perfectBadge = result.isPerfect
                ? '<span style="background:#10b981; color:white; padding:2px 8px; border-radius:10px; font-size:10px; margin-left:8px;">PERFECT MATCH</span>'
                : '';

            const takenBy = bidders[result.lineNbr];
            const takenBadge = takenBy
                ? '<span style="background:#4b5563; color:#f3f4f6; padding:2px 8px; border-radius:10px; font-size:10px; margin-left:8px;">Taken by ' + takenBy + '</span>'
                : '';

            html += `
                <div style="display:flex; justify-content:space-between; align-items:center; background:#16213e; padding:10px 15px; border-radius:5px; border-left:4px solid ${scoreColor};${takenBy ? ' opacity:0.6;' : ''}">
                    <div style="display:flex; align-items:center; gap:15px;">
                        <div style="text-align:center; min-width:50px;">
                            <div style="font-size:24px; font-weight:bold; color:${scoreColor};">${result.score}%</div>
                            <div style="font-size:10px; color:#888;">match</div>
                        </div>
                        <div>
                            <span style="font-weight:bold; color:#fff; cursor:pointer;" onclick="showCalendar('${result.lineNbr}'); hideMyLifeModal();">
                                ${favStar}Line ${result.displayNum} (${result.lineType})
                            </span>
                            ${perfectBadge}
                            ${takenBadge}
                            ${conflictInfo}
                        </div>
                    </div>
                    <div style="text-align:right; font-size:12px;">
                        <div style="color:#10b981;">${result.daysOff} days off</div>
                        <div style="color:#e94560;">${result.daysWorking} working</div>
                    </div>
                </div>
            `;
        });

        html += '</div>';
        container.innerHTML = html;
        document.getElementById('myLifeResults').style.display = 'block';
    }

    function filterMyLifeResults() {
        if (window.myLifeResults) {
            displayMyLifeResults(window.myLifeResults);
        }
    }

    // Export My Life dates to JSON file
    function exportMyLifeDates() {
        const dates = loadMyLifeDates();
        if (dates.length === 0) {
            alert('No dates to export. Add some important dates first!');
            return;
        }

        const exportData = {
            version: 1,
            exportedAt: new Date().toISOString(),
            bidYear: typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026,
            dates: dates
        };

        const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `my-life-dates-${exportData.bidYear}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    // Import My Life dates from JSON file
    function importMyLifeDates(event) {
        const file = event.target.files[0];
        if (!file) return;

        const reader = new FileReader();
        reader.onload = function(e) {
            try {
                const importData = JSON.parse(e.target.result);

                // Validate the data
                if (!importData.dates || !Array.isArray(importData.dates)) {
                    alert('Invalid file format. Please select a valid My Life dates file.');
                    return;
                }

                // Ask user what to do with existing dates
                const existingDates = loadMyLifeDates();
                let newDates;

                if (existingDates.length > 0) {
                    const action = confirm(
                        `You have ${existingDates.length} existing date(s).\n\n` +
                        `Click OK to MERGE with imported dates.\n` +
                        `Click Cancel to REPLACE with imported dates.`
                    );

                    if (action) {
                        // Merge - add imported dates to existing
                        newDates = [...existingDates, ...importData.dates];
                    } else {
                        // Replace - use only imported dates
                        newDates = importData.dates;
                    }
                } else {
                    newDates = importData.dates;
                }

                saveMyLifeDates(newDates);
                renderMyLifeList();

                alert(`Successfully imported ${importData.dates.length} date(s)!`);

            } catch (err) {
                console.error('Import error:', err);
                alert('Error reading file. Please make sure it\'s a valid JSON file.');
            }
        };

        reader.readAsText(file);

        // Reset the input so the same file can be selected again
        event.target.value = '';
    }

    // Check if a date is in My Life dates (for calendar highlighting)
    function isMyLifeDate(dateStr) {
        const myLifeDates = loadMyLifeDates();
        if (myLifeDates.length === 0) return null;

        // Convert dateStr format "2026-4-15" to comparable date
        const parts = dateStr.split('-');
        const checkDate = new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));

        for (let i = 0; i < myLifeDates.length; i++) {
            const item = myLifeDates[i];

            if (item.type === 'range') {
                const start = new Date(item.start + 'T00:00:00');
                const end = new Date(item.end + 'T00:00:00');
                if (checkDate >= start && checkDate <= end) {
                    return { label: item.label, priority: item.priority || 'must' };
                }
            } else {
                const itemDate = new Date(item.date + 'T00:00:00');
                if (checkDate.getTime() === itemDate.getTime()) {
                    return { label: item.label, priority: item.priority };
                }
            }
        }

        return null;
    }

    // ===========================================
    // YOUR EDIT STANDALONE FUNCTIONS
    // ===========================================

    function openYourEditStandalone() {
        // Populate the line picker dropdown
        populateYourEditLinePicker();

        // Show the modal
        document.getElementById('yourEditPickerModal').style.display = 'flex';
    }

    function hideYourEditPicker() {
        document.getElementById('yourEditPickerModal').style.display = 'none';
        // Clear search input
        const searchInput = document.getElementById('lineSearchInput');
        if (searchInput) searchInput.value = '';
    }

    // Open a saved Your Edit plan file straight from the bid page
    function openSavedPlanFromPicker(input) {
        const f = input.files && input.files[0];
        input.value = '';
        if (!f) return;
        const r = new FileReader();
        r.onload = function () {
            let plan = null;
            try { plan = JSON.parse(r.result); } catch (e) {}
            if (!plan || plan.app !== 'PolishBid-YourEdit' || typeof plan.line !== 'string') {
                alert('That file is not a Your Edit plan.');
                return;
            }
            const y = BID_CONFIG.getBidYear();
            if (Number(plan.bidYear) !== y) {
                alert('That plan is for bid year ' + plan.bidYear + '-' + (Number(plan.bidYear) + 1) + '. The bid page is on ' + y + '-' + (y + 1) + '.');
                return;
            }
            if (typeof ALL_LINES_CALENDAR === 'undefined' || !ALL_LINES_CALENDAR[plan.line]) {
                alert('Line ' + plan.line + ' from that plan was not found in this bid year.');
                return;
            }
            try { sessionStorage.setItem('yourEditPendingPlan', JSON.stringify(plan)); } catch (e) {}
            hideYourEditPicker();
            exportYearOverviewHTML(plan.line);
        };
        r.readAsText(f);
    }

    function selectAndLaunchYourEdit(lineNbr) {
        // Close the modal and launch directly
        hideYourEditPicker();
        exportYearOverviewHTML(lineNbr);
    }

    function populateYourEditLinePicker() {
        const container = document.getElementById('lineCardsContainer');
        if (!container) return;

        // Clear existing cards
        container.innerHTML = '';

        // Get favorites
        const favorites = loadFavorites();

        // Helper to create a line card
        function createLineCard(lineData, isFavorite) {
            const parts = lineData.lineNbr.split('-');
            const displayNum = parts[0];
            const lineType = parts.length > 1 ? parts[1] : 'SOM';

            const card = document.createElement('div');
            card.className = 'line-card' + (isFavorite ? ' favorite' : '');
            card.setAttribute('data-line', lineData.lineNbr);
            card.setAttribute('data-search', (lineData.lineNbr + ' ' + lineType + ' Line ' + displayNum).toLowerCase());
            card.onclick = function() { selectAndLaunchYourEdit(lineData.lineNbr); };

            // Build pattern HTML
            let patternHtml = '<div class="pattern-row">';
            for (let i = 0; i < 12; i++) {
                const shift = lineData.days[i];
                const isOff = shift === '--';
                const bgColor = isOff ? '#22c55e' : '#f97316';
                patternHtml += '<div class="pattern-cell" style="background:' + bgColor + ';color:#fff;">' + shift + '</div>';
            }
            patternHtml += '</div>';

            card.innerHTML =
                '<div class="card-header">' +
                    '<span class="line-name">' + (isFavorite ? '★ ' : '') + 'Line ' + displayNum + '</span>' +
                    '<span class="line-type ' + lineType.toLowerCase() + '">' + lineType + '</span>' +
                '</div>' +
                patternHtml;

            return card;
        }

        // Add favorites section
        if (favorites.length > 0) {
            const favHeader = document.createElement('div');
            favHeader.className = 'line-cards-section-header';
            favHeader.textContent = '★ Favorites';
            favHeader.style.gridColumn = '1 / -1';
            container.appendChild(favHeader);

            favorites.forEach(lineNbr => {
                const lineData = ANNUAL_BID.find(l => l.lineNbr === lineNbr);
                if (lineData) {
                    container.appendChild(createLineCard(lineData, true));
                }
            });
        }

        // Add SSOM section
        const ssomLines = ANNUAL_BID.filter(l => l.lineNbr.includes('-SSOM'));
        if (ssomLines.length > 0) {
            const ssomHeader = document.createElement('div');
            ssomHeader.className = 'line-cards-section-header';
            ssomHeader.textContent = 'SSOM Lines (' + ssomLines.length + ')';
            ssomHeader.style.gridColumn = '1 / -1';
            container.appendChild(ssomHeader);

            ssomLines.forEach(line => {
                const isFav = favorites.includes(line.lineNbr);
                container.appendChild(createLineCard(line, isFav));
            });
        }

        // Add SOM section
        const somLines = ANNUAL_BID.filter(l => l.lineNbr.includes('-SOM') && !l.lineNbr.includes('-SSOM'));
        if (somLines.length > 0) {
            const somHeader = document.createElement('div');
            somHeader.className = 'line-cards-section-header';
            somHeader.textContent = 'SOM Lines (' + somLines.length + ')';
            somHeader.style.gridColumn = '1 / -1';
            container.appendChild(somHeader);

            somLines.forEach(line => {
                const isFav = favorites.includes(line.lineNbr);
                container.appendChild(createLineCard(line, isFav));
            });
        }
    }

    function filterLineCards() {
        const searchInput = document.getElementById('lineSearchInput');
        const container = document.getElementById('lineCardsContainer');
        if (!searchInput || !container) return;

        const searchTerm = searchInput.value.toLowerCase().trim();
        const cards = container.querySelectorAll('.line-card');
        const headers = container.querySelectorAll('.line-cards-section-header');

        if (!searchTerm) {
            // Show all cards and headers
            cards.forEach(card => card.style.display = '');
            headers.forEach(header => header.style.display = '');
            return;
        }

        // Hide all headers when filtering
        headers.forEach(header => header.style.display = 'none');

        // Filter cards
        cards.forEach(card => {
            const searchData = card.getAttribute('data-search') || '';
            const lineNbr = card.getAttribute('data-line') || '';
            if (searchData.includes(searchTerm) || lineNbr.toLowerCase().includes(searchTerm)) {
                card.style.display = '';
            } else {
                card.style.display = 'none';
            }
        });
    }

    // Keep launchYourEdit for compatibility but it's not used with cards
    function launchYourEdit() {
        const select = document.getElementById('yourEditLinePicker');
        const lineNbr = select ? select.value : '';

        if (!lineNbr) {
            alert('Please click on a line card to select it.');
            return;
        }

        hideYourEditPicker();
        exportYearOverviewHTML(lineNbr);
    }

    // ===========================================
    // AUDIT LOG FUNCTIONS
    // ===========================================

    var auditLog = [];
    var lastAction = null;
    
    function logBidAction(action, personName, lineNbr, previousLine) {
        var entry = {
            timestamp: new Date().toISOString(),
            action: action,
            person: personName,
            line: lineNbr,
            previousLine: previousLine || null,
            admin: isAdmin ? 'Admin' : 'System'
        };
        
        auditLog.unshift(entry);
        
        // Keep last 500 entries in memory
        if (auditLog.length > 500) {
            auditLog = auditLog.slice(0, 500);
        }
        
        // Save to localStorage for persistence
        try {
            localStorage.setItem('polishBidAuditLog', JSON.stringify(auditLog));
        } catch (e) {
            console.error('Error saving audit log:', e);
        }
        
        // Track for undo
        if (action === 'ASSIGN' || action === 'REMOVE') {
            lastAction = entry;
            updateUndoButton();
        }
    }
    
    function loadAuditLog() {
        try {
            var stored = localStorage.getItem('polishBidAuditLog');
            auditLog = stored ? JSON.parse(stored) : [];
        } catch (e) {
            auditLog = [];
        }
    }
    
    function showAuditLog() {
        document.getElementById('auditLogModal').classList.add('show');
        refreshAuditLog();
    }
    
    function hideAuditLog() {
        document.getElementById('auditLogModal').classList.remove('show');
    }
    
    function refreshAuditLog() {
        loadAuditLog();
        var tbody = document.getElementById('auditLogTable');
        
        if (auditLog.length === 0) {
            tbody.innerHTML = '<tr><td colspan="5" style="padding:20px; text-align:center; color:#888;">No bid actions recorded yet.</td></tr>';
            return;
        }
        
        var html = '';
        auditLog.forEach(function(entry) {
            var time = new Date(entry.timestamp);
            var timeStr = time.toLocaleDateString() + ' ' + time.toLocaleTimeString();

            var actionColor = entry.action === 'ASSIGN' ? '#4ecca3' : (entry.action === 'REMOVE' ? '#e94560' : '#f0a500');
            var displayLine = getDisplayNumber(entry.line);

            html += '<tr style="border-bottom:1px solid #16213e;">' +
                '<td style="padding:8px; color:#888;">' + timeStr + '</td>' +
                '<td style="padding:8px; color:' + actionColor + '; font-weight:bold;">' + entry.action + '</td>' +
                '<td style="padding:8px; color:#fff;">' + entry.person + '</td>' +
                '<td style="padding:8px; color:#4ecca3;">' + displayLine + '</td>' +
                '<td style="padding:8px; color:#888;">' + entry.admin + '</td>' +
            '</tr>';
        });
        
        tbody.innerHTML = html;
    }
    
    function exportAuditLog() {
        loadAuditLog();
        
        if (auditLog.length === 0) {
            alert('No audit log entries to export');
            return;
        }
        
        var csv = 'Timestamp,Action,Person,Line,By\n';
        auditLog.forEach(function(entry) {
            csv += '"' + entry.timestamp + '","' + entry.action + '","' + entry.person + '","' + entry.line + '","' + entry.admin + '"\n';
        });
        
        var blob = new Blob([csv], { type: 'text/csv' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'polish_bid_audit_log_' + new Date().toISOString().split('T')[0] + '.csv';
        a.click();
        URL.revokeObjectURL(url);
    }

    // ===========================================
    // UNDO FUNCTIONS
    // ===========================================
    
    function updateUndoButton() {
        var btn = document.getElementById('undoBtn');
        if (btn && isAdmin) {
            btn.style.display = lastAction ? 'inline-block' : 'none';
            if (lastAction) {
                btn.title = 'Undo: ' + lastAction.action + ' ' + lastAction.person + ' on Line ' + lastAction.line;
            }
        }
    }
    
    function undoLastAction() {
        if (!lastAction) {
            alert('Nothing to undo');
            return;
        }
        
        var displayLine = getDisplayNumber(lastAction.line);
        var confirmMsg = 'Undo last action?\n\n' +
            'Action: ' + lastAction.action + '\n' +
            'Person: ' + lastAction.person + '\n' +
            'Line: ' + displayLine;
        
        if (!confirm(confirmMsg)) return;
        
        // Find the person's key
        var personKey = null;
        var allGroups = [
            { group: GROUP1, prefix: 'g1' },
            { group: GROUP2, prefix: 'g2' }
        ];
        
        for (var g = 0; g < allGroups.length; g++) {
            var groupInfo = allGroups[g];
            for (var p = 0; p < groupInfo.group.length; p++) {
                if (groupInfo.group[p].name === lastAction.person) {
                    personKey = groupInfo.prefix + '-' + groupInfo.group[p].nbr;
                    break;
                }
            }
            if (personKey) break;
        }
        
        if (!personKey) {
            alert('Could not find person to undo');
            return;
        }
        
        if (lastAction.action === 'ASSIGN') {
            // Undo assignment - remove the bid
            delete assignments[personKey];
            delete confirmations[personKey];
            logBidAction('UNDO-REMOVE', lastAction.person, lastAction.line, null);
        } else if (lastAction.action === 'REMOVE') {
            // Undo removal - restore the bid
            if (lastAction.previousLine) {
                assignments[personKey] = lastAction.previousLine;
                logBidAction('UNDO-RESTORE', lastAction.person, lastAction.previousLine, null);
            }
        }
        
        lastAction = null;
        updateUndoButton();
        saveToCloud();
        renderAll();
    }

    // ===========================================
    // PRINT BID SUMMARY FUNCTIONS
    // ===========================================
    
    function printBidSummary(lineNbr) {
        var lineData = ANNUAL_BID.find(function(l) { return l.lineNbr === lineNbr; });
        if (!lineData) return;
        
        var calendar = ALL_LINES_CALENDAR[lineNbr];
        if (!calendar) return;
        
        var lineToBidder = getLineToBidder();
        var bidder = lineToBidder[lineNbr] || 'Not Assigned';
        var ptoDates = loadPTODates();
        
        // Count work days, off days, holidays off
        var workDays = 0;
        var offDays = 0;
        var holidaysOff = 0;
        var ptoConflicts = 0;

        // Use dynamic HOLIDAYS from current bid year
        var holidaysObj = window.HOLIDAYS || HOLIDAYS || {};

        for (var dateStr in calendar.days) {
            var dayData = calendar.days[dateStr];
            if (dayData.s === '--') {
                offDays++;
                if (holidaysObj[dateStr]) {
                    holidaysOff++;
                }
            } else {
                workDays++;
                if (isPTODate(dateStr)) {
                    ptoConflicts++;
                }
            }
        }
        
        // Build print content
        var html = '<!DOCTYPE html><html><head><title>Line ' + lineNbr + ' Summary</title>' +
            '<style>' +
            'body { font-family: Arial, sans-serif; padding: 20px; max-width: 800px; margin: 0 auto; }' +
            'h1 { color: #e94560; border-bottom: 2px solid #e94560; padding-bottom: 10px; }' +
            'h2 { color: #4ecca3; margin-top: 25px; }' +
            '.stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 15px; margin: 20px 0; }' +
            '.stat-box { background: #f5f5f5; padding: 15px; border-radius: 8px; text-align: center; }' +
            '.stat-value { font-size: 28px; font-weight: bold; color: #16213e; }' +
            '.stat-label { font-size: 12px; color: #666; }' +
            '.pattern { display: flex; gap: 5px; margin: 15px 0; }' +
            '.pattern-day { width: 50px; height: 40px; display: flex; align-items: center; justify-content: center; border-radius: 5px; font-weight: bold; font-size: 12px; }' +
            '.holidays { margin-top: 20px; }' +
            '.holiday-row { display: flex; justify-content: space-between; padding: 8px; border-bottom: 1px solid #eee; }' +
            '.holiday-off { color: #4ecca3; font-weight: bold; }' +
            '.holiday-work { color: #e94560; }' +
            '@media print { body { padding: 0; } }' +
            '</style></head><body>';
        
        html += '<h1>Line ' + lineNbr + ' (' + lineData.lineDesc + ')</h1>';
        html += '<p><strong>Bidder:</strong> ' + bidder + '</p>';
        
        html += '<h2>12-Day Pattern</h2>';
        html += '<div class="pattern">';
        for (var i = 0; i < 12; i++) {
            var dayCode = lineData.dayCodes[i];
            var bgColor = getColorForCode(dayCode);
            var textColor = needsLightText(dayCode) ? '#fff' : '#000';
            html += '<div class="pattern-day" style="background:' + bgColor + '; color:' + textColor + ';">' + lineData.days[i] + '</div>';
        }
        html += '</div>';
        
        html += '<h2>Annual Statistics</h2>';
        html += '<div class="stats">';
        html += '<div class="stat-box"><div class="stat-value">' + workDays + '</div><div class="stat-label">Work Days</div></div>';
        html += '<div class="stat-box"><div class="stat-value">' + offDays + '</div><div class="stat-label">Off Days</div></div>';
        html += '<div class="stat-box"><div class="stat-value">' + holidaysOff + '/' + getHolidayTotal() + '</div><div class="stat-label">Holidays Off</div></div>';
        html += '</div>';
        
        if (ptoDates.length > 0) {
            html += '<div class="stats">';
            html += '<div class="stat-box" style="background:#ffe5e5;"><div class="stat-value" style="color:#e94560;">' + ptoConflicts + '</div><div class="stat-label">PTO Conflicts</div></div>';
            html += '</div>';
        }
        
        html += '<h2>Holiday Schedule</h2>';
        html += '<div class="holidays">';

        // Use HOLIDAY_PATTERN_MAP which has full holiday info (name, date, etc.)
        var patternMap = window.HOLIDAY_PATTERN_MAP || {};
        var holidayList = [];

        // Convert pattern map to sorted array
        Object.keys(patternMap).forEach(function(abbrev) {
            var h = patternMap[abbrev];
            if (h && h.date) {
                holidayList.push({
                    abbrev: abbrev,
                    date: h.date,
                    name: h.name || abbrev,
                    fullDate: h.fullDate || h.date
                });
            }
        });

        // Sort by date
        holidayList.sort(function(a, b) {
            return new Date(a.date.replace(/-/g, '/')) - new Date(b.date.replace(/-/g, '/'));
        });

        holidayList.forEach(function(h) {
            var dayData = calendar.days[h.date];
            var isOff = dayData && dayData.s === '--';

            html += '<div class="holiday-row">' +
                '<span>' + h.name + ' <span style="color:#888; font-size:11px;">(' + h.fullDate + ')</span></span>' +
                '<span class="' + (isOff ? 'holiday-off' : 'holiday-work') + '">' + (isOff ? '✓ OFF' : (dayData ? dayData.s : 'WORK')) + '</span>' +
            '</div>';
        });
        
        html += '</div>';
        
        html += '<p style="margin-top:30px; color:#888; font-size:11px;">Generated ' + new Date().toLocaleString() + '</p>';
        html += '</body></html>';
        
        var printWindow = window.open('', '_blank');
        printWindow.document.write(html);
        printWindow.document.close();
        printWindow.print();
    }

    // Initialize audit log on load
    loadAuditLog();

    // ===========================================
    // NEXT YEAR SETUP FUNCTIONS
    // ===========================================
    
    // All holidays data from 2025-2051
    const ALL_HOLIDAYS_DATA = {
        "2025-2026": {
            holidays: [
                { name: "Easter", date: "2025-04-20", patternDay: 8, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2025-05-11", patternDay: 5, abbrev: "MOM" },
                { name: "Memorial Day", date: "2025-05-26", patternDay: 8, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2025-06-15", patternDay: 4, abbrev: "DAD" },
                { name: "Independence Day", date: "2025-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2025-09-01", patternDay: 10, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2025-11-27", patternDay: 1, abbrev: "THX" },
                { name: "Christmas", date: "2025-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2026-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2026-02-08", patternDay: 2, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2026-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2026-2027": {
            holidays: [
                { name: "Easter", date: "2026-04-05", patternDay: 5, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2026-05-10", patternDay: 4, abbrev: "MOM" },
                { name: "Memorial Day", date: "2026-05-25", patternDay: 7, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2026-06-21", patternDay: 10, abbrev: "DAD" },
                { name: "Independence Day", date: "2026-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2026-09-07", patternDay: 4, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2026-11-26", patternDay: 12, abbrev: "THX" },
                { name: "Christmas", date: "2026-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2027-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2027-02-14", patternDay: 8, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2027-03-17", patternDay: 3, abbrev: "STPAT" },
                { name: "Easter (2nd)", date: "2027-03-28", patternDay: 2, abbrev: "EAST2" }
            ],
            twoEasters: true, noEaster: false
        },
        "2027-2028": {
            holidays: [
                { name: "Mother's Day", date: "2027-05-09", patternDay: 3, abbrev: "MOM" },
                { name: "Memorial Day", date: "2027-05-31", patternDay: 1, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2027-06-20", patternDay: 9, abbrev: "DAD" },
                { name: "Independence Day", date: "2027-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2027-09-06", patternDay: 3, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2027-11-25", patternDay: 11, abbrev: "THX" },
                { name: "Christmas", date: "2027-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2028-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2028-02-13", patternDay: 7, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2028-03-17", patternDay: 4, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: true
        },
        "2028-2029": {
            holidays: [
                { name: "Easter", date: "2028-04-16", patternDay: 4, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2028-05-14", patternDay: 8, abbrev: "MOM" },
                { name: "Memorial Day", date: "2028-05-29", patternDay: 11, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2028-06-18", patternDay: 7, abbrev: "DAD" },
                { name: "Independence Day", date: "2028-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2028-09-04", patternDay: 1, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2028-11-23", patternDay: 9, abbrev: "THX" },
                { name: "Christmas", date: "2028-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2029-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2029-02-11", patternDay: 5, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2029-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2029-2030": {
            holidays: [
                { name: "Easter", date: "2029-04-01", patternDay: 1, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2029-05-13", patternDay: 7, abbrev: "MOM" },
                { name: "Memorial Day", date: "2029-05-28", patternDay: 10, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2029-06-17", patternDay: 6, abbrev: "DAD" },
                { name: "Independence Day", date: "2029-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2029-09-03", patternDay: 12, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2029-11-22", patternDay: 8, abbrev: "THX" },
                { name: "Christmas", date: "2029-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2030-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2030-02-10", patternDay: 4, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2030-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2030-2031": {
            holidays: [
                { name: "Easter", date: "2030-04-21", patternDay: 9, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2030-05-12", patternDay: 6, abbrev: "MOM" },
                { name: "Memorial Day", date: "2030-05-27", patternDay: 9, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2030-06-16", patternDay: 5, abbrev: "DAD" },
                { name: "Independence Day", date: "2030-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2030-09-02", patternDay: 11, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2030-11-28", patternDay: 2, abbrev: "THX" },
                { name: "Christmas", date: "2030-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2031-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2031-02-09", patternDay: 3, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2031-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2031-2032": {
            holidays: [
                { name: "Easter", date: "2031-04-13", patternDay: 1, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2031-05-11", patternDay: 5, abbrev: "MOM" },
                { name: "Memorial Day", date: "2031-05-26", patternDay: 8, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2031-06-15", patternDay: 4, abbrev: "DAD" },
                { name: "Independence Day", date: "2031-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2031-09-01", patternDay: 10, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2031-11-27", patternDay: 1, abbrev: "THX" },
                { name: "Christmas", date: "2031-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2032-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2032-02-08", patternDay: 2, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2032-03-17", patternDay: 4, abbrev: "STPAT" },
                { name: "Easter (2nd)", date: "2032-03-28", patternDay: 3, abbrev: "EAST2" }
            ],
            twoEasters: true, noEaster: false
        },
        "2032-2033": {
            holidays: [
                { name: "Mother's Day", date: "2032-05-09", patternDay: 3, abbrev: "MOM" },
                { name: "Memorial Day", date: "2032-05-31", patternDay: 1, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2032-06-20", patternDay: 9, abbrev: "DAD" },
                { name: "Independence Day", date: "2032-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2032-09-06", patternDay: 3, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2032-11-25", patternDay: 11, abbrev: "THX" },
                { name: "Christmas", date: "2032-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2033-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2033-02-13", patternDay: 7, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2033-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: true
        },
        "2033-2034": {
            holidays: [
                { name: "Easter", date: "2033-04-17", patternDay: 5, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2033-05-08", patternDay: 2, abbrev: "MOM" },
                { name: "Memorial Day", date: "2033-05-30", patternDay: 12, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2033-06-19", patternDay: 8, abbrev: "DAD" },
                { name: "Independence Day", date: "2033-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2033-09-05", patternDay: 2, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2033-11-24", patternDay: 10, abbrev: "THX" },
                { name: "Christmas", date: "2033-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2034-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2034-02-12", patternDay: 6, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2034-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2034-2035": {
            holidays: [
                { name: "Easter", date: "2034-04-09", patternDay: 9, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2034-05-14", patternDay: 8, abbrev: "MOM" },
                { name: "Memorial Day", date: "2034-05-29", patternDay: 11, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2034-06-18", patternDay: 7, abbrev: "DAD" },
                { name: "Independence Day", date: "2034-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2034-09-04", patternDay: 1, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2034-11-23", patternDay: 9, abbrev: "THX" },
                { name: "Christmas", date: "2034-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2035-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2035-02-11", patternDay: 5, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2035-03-17", patternDay: 3, abbrev: "STPAT" },
                { name: "Easter (2nd)", date: "2035-03-25", patternDay: 11, abbrev: "EAST2" }
            ],
            twoEasters: true, noEaster: false
        },
        "2035-2036": {
            holidays: [
                { name: "Mother's Day", date: "2035-05-13", patternDay: 7, abbrev: "MOM" },
                { name: "Memorial Day", date: "2035-05-28", patternDay: 10, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2035-06-17", patternDay: 6, abbrev: "DAD" },
                { name: "Independence Day", date: "2035-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2035-09-03", patternDay: 12, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2035-11-22", patternDay: 8, abbrev: "THX" },
                { name: "Christmas", date: "2035-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2036-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2036-02-10", patternDay: 4, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2036-03-17", patternDay: 4, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: true
        },
        "2036-2037": {
            holidays: [
                { name: "Easter", date: "2036-04-13", patternDay: 1, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2036-05-11", patternDay: 5, abbrev: "MOM" },
                { name: "Memorial Day", date: "2036-05-26", patternDay: 8, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2036-06-15", patternDay: 4, abbrev: "DAD" },
                { name: "Independence Day", date: "2036-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2036-09-01", patternDay: 10, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2036-11-27", patternDay: 1, abbrev: "THX" },
                { name: "Christmas", date: "2036-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2037-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2037-02-08", patternDay: 2, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2037-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2037-2038": {
            holidays: [
                { name: "Easter", date: "2037-04-05", patternDay: 5, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2037-05-10", patternDay: 4, abbrev: "MOM" },
                { name: "Memorial Day", date: "2037-05-25", patternDay: 7, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2037-06-21", patternDay: 10, abbrev: "DAD" },
                { name: "Independence Day", date: "2037-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2037-09-07", patternDay: 4, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2037-11-26", patternDay: 12, abbrev: "THX" },
                { name: "Christmas", date: "2037-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2038-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2038-02-14", patternDay: 8, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2038-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2038-2039": {
            holidays: [
                { name: "Easter", date: "2038-04-25", patternDay: 1, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2038-05-09", patternDay: 3, abbrev: "MOM" },
                { name: "Memorial Day", date: "2038-05-31", patternDay: 1, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2038-06-20", patternDay: 9, abbrev: "DAD" },
                { name: "Independence Day", date: "2038-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2038-09-06", patternDay: 3, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2038-11-25", patternDay: 11, abbrev: "THX" },
                { name: "Christmas", date: "2038-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2039-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2039-02-13", patternDay: 7, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2039-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2039-2040": {
            holidays: [
                { name: "Easter", date: "2039-04-10", patternDay: 10, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2039-05-08", patternDay: 2, abbrev: "MOM" },
                { name: "Memorial Day", date: "2039-05-30", patternDay: 12, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2039-06-19", patternDay: 8, abbrev: "DAD" },
                { name: "Independence Day", date: "2039-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2039-09-05", patternDay: 2, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2039-11-24", patternDay: 10, abbrev: "THX" },
                { name: "Christmas", date: "2039-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2040-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2040-02-12", patternDay: 6, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2040-03-17", patternDay: 4, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2040-2041": {
            holidays: [
                { name: "Easter", date: "2040-04-01", patternDay: 1, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2040-05-13", patternDay: 7, abbrev: "MOM" },
                { name: "Memorial Day", date: "2040-05-28", patternDay: 10, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2040-06-17", patternDay: 6, abbrev: "DAD" },
                { name: "Independence Day", date: "2040-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2040-09-03", patternDay: 12, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2040-11-22", patternDay: 8, abbrev: "THX" },
                { name: "Christmas", date: "2040-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2041-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2041-02-10", patternDay: 4, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2041-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2041-2042": {
            holidays: [
                { name: "Easter", date: "2041-04-21", patternDay: 9, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2041-05-12", patternDay: 6, abbrev: "MOM" },
                { name: "Memorial Day", date: "2041-05-27", patternDay: 9, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2041-06-16", patternDay: 5, abbrev: "DAD" },
                { name: "Independence Day", date: "2041-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2041-09-02", patternDay: 11, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2041-11-28", patternDay: 2, abbrev: "THX" },
                { name: "Christmas", date: "2041-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2042-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2042-02-09", patternDay: 3, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2042-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2042-2043": {
            holidays: [
                { name: "Easter", date: "2042-04-06", patternDay: 6, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2042-05-11", patternDay: 5, abbrev: "MOM" },
                { name: "Memorial Day", date: "2042-05-26", patternDay: 8, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2042-06-15", patternDay: 4, abbrev: "DAD" },
                { name: "Independence Day", date: "2042-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2042-09-01", patternDay: 10, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2042-11-27", patternDay: 1, abbrev: "THX" },
                { name: "Christmas", date: "2042-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2043-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2043-02-08", patternDay: 2, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2043-03-17", patternDay: 3, abbrev: "STPAT" },
                { name: "Easter (2nd)", date: "2043-03-29", patternDay: 3, abbrev: "EAST2" }
            ],
            twoEasters: true, noEaster: false
        },
        "2043-2044": {
            holidays: [
                { name: "Mother's Day", date: "2043-05-10", patternDay: 4, abbrev: "MOM" },
                { name: "Memorial Day", date: "2043-05-25", patternDay: 7, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2043-06-21", patternDay: 10, abbrev: "DAD" },
                { name: "Independence Day", date: "2043-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2043-09-07", patternDay: 4, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2043-11-26", patternDay: 12, abbrev: "THX" },
                { name: "Christmas", date: "2043-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2044-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2044-02-14", patternDay: 8, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2044-03-17", patternDay: 4, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: true
        },
        "2044-2045": {
            holidays: [
                { name: "Easter", date: "2044-04-17", patternDay: 5, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2044-05-08", patternDay: 2, abbrev: "MOM" },
                { name: "Memorial Day", date: "2044-05-30", patternDay: 12, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2044-06-19", patternDay: 8, abbrev: "DAD" },
                { name: "Independence Day", date: "2044-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2044-09-05", patternDay: 2, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2044-11-24", patternDay: 10, abbrev: "THX" },
                { name: "Christmas", date: "2044-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2045-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2045-02-12", patternDay: 6, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2045-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2045-2046": {
            holidays: [
                { name: "Easter", date: "2045-04-09", patternDay: 9, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2045-05-14", patternDay: 8, abbrev: "MOM" },
                { name: "Memorial Day", date: "2045-05-29", patternDay: 11, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2045-06-18", patternDay: 7, abbrev: "DAD" },
                { name: "Independence Day", date: "2045-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2045-09-04", patternDay: 1, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2045-11-23", patternDay: 9, abbrev: "THX" },
                { name: "Christmas", date: "2045-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2046-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2046-02-11", patternDay: 5, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2046-03-17", patternDay: 3, abbrev: "STPAT" },
                { name: "Easter (2nd)", date: "2046-03-25", patternDay: 11, abbrev: "EAST2" }
            ],
            twoEasters: true, noEaster: false
        },
        "2046-2047": {
            holidays: [
                { name: "Mother's Day", date: "2046-05-13", patternDay: 7, abbrev: "MOM" },
                { name: "Memorial Day", date: "2046-05-28", patternDay: 10, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2046-06-17", patternDay: 6, abbrev: "DAD" },
                { name: "Independence Day", date: "2046-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2046-09-03", patternDay: 12, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2046-11-22", patternDay: 8, abbrev: "THX" },
                { name: "Christmas", date: "2046-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2047-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2047-02-10", patternDay: 4, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2047-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: true
        },
        "2047-2048": {
            holidays: [
                { name: "Easter", date: "2047-04-14", patternDay: 2, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2047-05-12", patternDay: 6, abbrev: "MOM" },
                { name: "Memorial Day", date: "2047-05-27", patternDay: 9, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2047-06-16", patternDay: 5, abbrev: "DAD" },
                { name: "Independence Day", date: "2047-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2047-09-02", patternDay: 11, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2047-11-28", patternDay: 2, abbrev: "THX" },
                { name: "Christmas", date: "2047-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2048-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2048-02-09", patternDay: 3, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2048-03-17", patternDay: 4, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2048-2049": {
            holidays: [
                { name: "Easter", date: "2048-04-05", patternDay: 5, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2048-05-10", patternDay: 4, abbrev: "MOM" },
                { name: "Memorial Day", date: "2048-05-25", patternDay: 7, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2048-06-21", patternDay: 10, abbrev: "DAD" },
                { name: "Independence Day", date: "2048-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2048-09-07", patternDay: 4, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2048-11-26", patternDay: 12, abbrev: "THX" },
                { name: "Christmas", date: "2048-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2049-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2049-02-14", patternDay: 8, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2049-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2049-2050": {
            holidays: [
                { name: "Easter", date: "2049-04-18", patternDay: 6, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2049-05-09", patternDay: 3, abbrev: "MOM" },
                { name: "Memorial Day", date: "2049-05-31", patternDay: 1, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2049-06-20", patternDay: 9, abbrev: "DAD" },
                { name: "Independence Day", date: "2049-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2049-09-06", patternDay: 3, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2049-11-25", patternDay: 11, abbrev: "THX" },
                { name: "Christmas", date: "2049-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2050-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2050-02-13", patternDay: 7, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2050-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        },
        "2050-2051": {
            holidays: [
                { name: "Easter", date: "2050-04-10", patternDay: 10, abbrev: "EAST1" },
                { name: "Mother's Day", date: "2050-05-08", patternDay: 2, abbrev: "MOM" },
                { name: "Memorial Day", date: "2050-05-30", patternDay: 12, abbrev: "MEMOR" },
                { name: "Father's Day", date: "2050-06-19", patternDay: 8, abbrev: "DAD" },
                { name: "Independence Day", date: "2050-07-04", patternDay: 11, abbrev: "4TH" },
                { name: "Labor Day", date: "2050-09-05", patternDay: 2, abbrev: "LABOR" },
                { name: "Thanksgiving", date: "2050-11-24", patternDay: 10, abbrev: "THX" },
                { name: "Christmas", date: "2050-12-25", patternDay: 5, abbrev: "XMAS" },
                { name: "New Year's Day", date: "2051-01-01", patternDay: 12, abbrev: "NYD" },
                { name: "Super Bowl", date: "2051-02-12", patternDay: 6, abbrev: "SUPER" },
                { name: "St. Patrick's Day", date: "2051-03-17", patternDay: 3, abbrev: "STPAT" }
            ],
            twoEasters: false, noEaster: false
        }
    };
    
    // Setup data storage
    let setupData = {
        bidYear: null,
        holidays: [],
        superBowlDate: null,
        bidStartDate: null,
        bidStartTime: '05:00',
        bidInterval: 10,
        ssomList: [],
        somList: [],
        linePatterns: []
    };
    
    function showNextYearSetup() {
        document.getElementById('nextYearSetupModal').classList.add('show');
        populateBidYearDropdown();
    }
    
    function hideNextYearSetup() {
        document.getElementById('nextYearSetupModal').classList.remove('show');
    }
    
    function populateBidYearDropdown() {
        const select = document.getElementById('setupBidYear');
        select.innerHTML = '<option value="">-- Select Bid Year --</option>';
        
        Object.keys(ALL_HOLIDAYS_DATA).sort().forEach(year => {
            const data = ALL_HOLIDAYS_DATA[year];
            let label = year;
            if (data.twoEasters) label += ' ✨ (Two Easters!)';
            if (data.noEaster) label += ' ❌ (No Easter)';
            
            const option = document.createElement('option');
            option.value = year;
            option.textContent = label;
            select.appendChild(option);
        });
    }
    
    function loadHolidaysForYear() {
        const bidYear = document.getElementById('setupBidYear').value;
        if (!bidYear || !ALL_HOLIDAYS_DATA[bidYear]) {
            document.getElementById('bidYearInfo').textContent = '';
            document.getElementById('holidaysPreviewSection').style.display = 'none';
            return;
        }
        
        const data = ALL_HOLIDAYS_DATA[bidYear];
        setupData.bidYear = bidYear;
        setupData.holidays = data.holidays;
        
        // Update info text
        let info = `${data.holidays.length} holidays`;
        if (data.twoEasters) info += ' • ✨ Two Easters this year!';
        if (data.noEaster) info += ' • ❌ No Easter this year';
        document.getElementById('bidYearInfo').innerHTML = `<span style="color:#4ecca3;">${info}</span>`;
        
        // Find and set Super Bowl date
        const superBowl = data.holidays.find(h => h.abbrev === 'SUPER');
        if (superBowl) {
            document.getElementById('setupSuperBowlDate').value = superBowl.date;
            setupData.superBowlDate = superBowl.date;
            updateSuperBowlDayOfWeek();
        }
        
        // Show holidays preview
        displayHolidaysPreview(data);
    }
    
    function updateSuperBowlDayOfWeek() {
        const dateInput = document.getElementById('setupSuperBowlDate').value;
        if (!dateInput) {
            document.getElementById('superBowlDayOfWeek').textContent = '';
            return;
        }
        
        const date = new Date(dateInput + 'T12:00:00');
        const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        const dayName = days[date.getDay()];
        
        const isCorrect = dayName === 'Sunday';
        document.getElementById('superBowlDayOfWeek').innerHTML = isCorrect 
            ? `<span style="color:#4ecca3;">✓ ${dayName}</span>`
            : `<span style="color:#e94560;">⚠️ ${dayName} - Super Bowl should be Sunday!</span>`;
    }
    
    // Add event listener for Super Bowl date change
    document.getElementById('setupSuperBowlDate')?.addEventListener('change', updateSuperBowlDayOfWeek);
    
    function displayHolidaysPreview(data) {
        const container = document.getElementById('holidaysPreviewContent');
        let html = '<table style="width:100%; font-size:11px; border-collapse:collapse;">';
        html += '<tr style="color:#4ecca3; border-bottom:1px solid #4ecca3;"><th style="padding:5px; text-align:left;">Holiday</th><th style="padding:5px;">Date</th><th style="padding:5px;">Pattern Day</th><th style="padding:5px;">Abbrev</th></tr>';
        
        data.holidays.forEach(h => {
            const date = new Date(h.date + 'T12:00:00');
            const dateStr = date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
            const isSuperBowl = h.abbrev === 'SUPER';
            const rowStyle = isSuperBowl ? 'background:#f0a50033;' : '';
            
            html += `<tr style="${rowStyle}">
                <td style="padding:5px; color:#fff;">${h.name}${isSuperBowl ? ' 🏈' : ''}</td>
                <td style="padding:5px; color:#888; text-align:center;">${dateStr}</td>
                <td style="padding:5px; color:#4ecca3; text-align:center; font-weight:bold;">${h.patternDay}</td>
                <td style="padding:5px; color:#f0a500; text-align:center;">${h.abbrev}</td>
            </tr>`;
        });
        
        html += '</table>';
        container.innerHTML = html;
        document.getElementById('holidaysPreviewSection').style.display = 'block';
    }
    
    function parseSSOMList() {
        const text = document.getElementById('setupSSOMList').value.trim();
        if (!text) {
            document.getElementById('ssomParseStatus').innerHTML = '<span style="color:#e94560;">Please paste SSOM list</span>';
            return;
        }
        
        const lines = text.split('\n').filter(l => l.trim());
        const parsed = [];
        
        lines.forEach((line, index) => {
            const parts = line.split('\t');
            if (parts.length >= 2) {
                const name = parts[1] ? parts[1].trim() : parts[0].trim();
                parsed.push({ nbr: index + 1, name: name });
            } else if (parts[0].trim()) {
                parsed.push({ nbr: index + 1, name: parts[0].trim() });
            }
        });
        
        if (parsed.length > 0) {
            setupData.ssomList = parsed;
            document.getElementById('ssomParseStatus').innerHTML = `<span style="color:#4ecca3;">✓ Parsed ${parsed.length} SSOM bidders</span>`;
        } else {
            document.getElementById('ssomParseStatus').innerHTML = '<span style="color:#e94560;">Could not parse - check format</span>';
        }
    }
    
    function parseSOMList() {
        const text = document.getElementById('setupSOMList').value.trim();
        if (!text) {
            document.getElementById('somParseStatus').innerHTML = '<span style="color:#e94560;">Please paste SOM list</span>';
            return;
        }
        
        const lines = text.split('\n').filter(l => l.trim());
        const parsed = [];
        
        lines.forEach((line, index) => {
            const parts = line.split('\t');
            if (parts.length >= 2) {
                const name = parts[1] ? parts[1].trim() : parts[0].trim();
                parsed.push({ nbr: index + 1, name: name });
            } else if (parts[0].trim()) {
                parsed.push({ nbr: index + 1, name: parts[0].trim() });
            }
        });
        
        if (parsed.length > 0) {
            setupData.somList = parsed;
            document.getElementById('somParseStatus').innerHTML = `<span style="color:#4ecca3;">✓ Parsed ${parsed.length} SOM bidders</span>`;
        } else {
            document.getElementById('somParseStatus').innerHTML = '<span style="color:#e94560;">Could not parse - check format</span>';
        }
    }
    
    function parseLinePatterns() {
        const text = document.getElementById('setupLinePatterns').value.trim();
        if (!text) {
            document.getElementById('linePatternsParseStatus').innerHTML = '<span style="color:#e94560;">Please paste line patterns</span>';
            return;
        }
        
        const lines = text.split('\n').filter(l => l.trim());
        const parsed = [];
        
        lines.forEach(line => {
            const parts = line.split('\t');
            if (parts.length >= 14) {
                const lineNbr = parts[0].trim();
                const lineDesc = parts[1].trim();
                const days = parts.slice(2, 14).map(d => d.trim() || '--');
                const colorCode = parseInt(parts[14]) || 8;
                
                // Generate day codes based on shift values
                const dayCodes = days.map(d => d === '--' ? 8 : 1);
                
                parsed.push({
                    lineNbr: lineNbr,
                    lineDesc: lineDesc,
                    days: days,
                    dayCodes: dayCodes,
                    lineColorCode: colorCode
                });
            }
        });
        
        if (parsed.length > 0) {
            setupData.linePatterns = parsed;
            document.getElementById('linePatternsParseStatus').innerHTML = `<span style="color:#4ecca3;">✓ Parsed ${parsed.length} lines</span>`;
        } else {
            document.getElementById('linePatternsParseStatus').innerHTML = '<span style="color:#e94560;">Could not parse - check format (need 15 columns)</span>';
        }
    }
    
    function generateNextYearPreview() {
        // Validate all inputs
        const errors = [];
        
        if (!setupData.bidYear) errors.push('Select a bid year');
        if (!document.getElementById('setupBidStartDate').value) errors.push('Enter bid start date');
        if (setupData.ssomList.length === 0) errors.push('Parse SSOM seniority list');
        if (setupData.somList.length === 0) errors.push('Parse SOM seniority list');
        if (setupData.linePatterns.length === 0) errors.push('Parse line patterns');
        
        if (errors.length > 0) {
            document.getElementById('setupPreviewContent').innerHTML = `<div style="color:#e94560;"><strong>Missing required data:</strong><ul>${errors.map(e => '<li>' + e + '</li>').join('')}</ul></div>`;
            document.getElementById('setupPreviewArea').style.display = 'block';
            return;
        }
        
        // Store bid schedule settings
        setupData.bidStartDate = document.getElementById('setupBidStartDate').value;
        setupData.bidStartTime = document.getElementById('setupBidStartTime').value;
        setupData.bidInterval = parseInt(document.getElementById('setupBidInterval').value) || 10;
        setupData.superBowlDate = document.getElementById('setupSuperBowlDate').value;
        
        // Generate preview
        let html = '<div style="color:#4ecca3; margin-bottom:15px;"><strong>✓ All data validated successfully!</strong></div>';
        
        html += '<table style="width:100%; font-size:12px; border-collapse:collapse;">';
        html += '<tr><td style="padding:5px; color:#888;">Bid Year:</td><td style="padding:5px; color:#fff; font-weight:bold;">' + setupData.bidYear + '</td></tr>';
        html += '<tr><td style="padding:5px; color:#888;">Holidays:</td><td style="padding:5px; color:#fff;">' + setupData.holidays.length + ' holidays configured</td></tr>';
        html += '<tr><td style="padding:5px; color:#888;">Bid Start:</td><td style="padding:5px; color:#fff;">' + setupData.bidStartDate + ' at ' + setupData.bidStartTime + '</td></tr>';
        html += '<tr><td style="padding:5px; color:#888;">Interval:</td><td style="padding:5px; color:#fff;">' + setupData.bidInterval + ' minutes</td></tr>';
        html += '<tr><td style="padding:5px; color:#888;">SSOM Bidders:</td><td style="padding:5px; color:#fff;">' + setupData.ssomList.length + '</td></tr>';
        html += '<tr><td style="padding:5px; color:#888;">SOM Bidders:</td><td style="padding:5px; color:#fff;">' + setupData.somList.length + '</td></tr>';
        html += '<tr><td style="padding:5px; color:#888;">Total Bidders:</td><td style="padding:5px; color:#4ecca3; font-weight:bold;">' + (setupData.ssomList.length + setupData.somList.length) + '</td></tr>';
        html += '<tr><td style="padding:5px; color:#888;">Line Patterns:</td><td style="padding:5px; color:#fff;">' + setupData.linePatterns.length + ' lines</td></tr>';
        html += '</table>';
        
        html += '<div style="margin-top:15px; padding:10px; background:#4ecca333; border-radius:5px;">';
        html += '<strong style="color:#4ecca3;">Files that will be generated:</strong>';
        html += '<ul style="margin:10px 0 0 20px; color:#ccc;">';
        html += '<li>bidding_final.js (with new GROUP1, GROUP2, HOLIDAYS)</li>';
        html += '<li>patterns.json (line patterns from Pattern Builder)</li>';
        html += '<li>bid_times.html (bid schedule)</li>';
        html += '</ul>';
        html += '</div>';
        
        document.getElementById('setupPreviewContent').innerHTML = html;
        document.getElementById('setupPreviewArea').style.display = 'block';
        document.getElementById('downloadFilesBtn').disabled = false;
        document.getElementById('downloadFilesBtn').style.background = '#4ecca3';
        document.getElementById('downloadFilesBtn').style.color = '#1a1a2e';
    }
    
    function downloadGeneratedFiles() {
        if (!setupData.bidYear) {
            alert('Please generate preview first');
            return;
        }

        // Generate and download each file
        // Note: patterns.json should be downloaded from Pattern Builder
        generateAndDownloadBiddingFinalJS();
        setTimeout(() => generateAndDownloadBidTimesHTML(), 500);

        showNotificationBanner('✓ Files downloaded! Remember to copy patterns.json from Pattern Builder.');
    }
    
    function generateAndDownloadBiddingFinalJS() {
        const years = setupData.bidYear.split('-');
        const startYear = parseInt(years[0]);
        const endYear = parseInt(years[1]);
        
        // Generate HOLIDAYS object
        let holidaysCode = '    const HOLIDAYS = {\n';
        setupData.holidays.forEach(h => {
            const dateParts = h.date.split('-');
            const dateKey = `'${dateParts[0]}-${parseInt(dateParts[1])}-${parseInt(dateParts[2])}'`;
            holidaysCode += `        ${dateKey}: '${h.abbrev}',\n`;
        });
        holidaysCode = holidaysCode.slice(0, -2) + '\n    };\n';
        
        // Generate GROUP1 and GROUP2
        const group1Code = '    const GROUP1 = ' + JSON.stringify(setupData.ssomList) + ';\n';
        const group2Code = '    const GROUP2 = ' + JSON.stringify(setupData.somList) + ';\n';
        
        // Create instructions file content
        let content = `// ============================================
// GENERATED CONFIGURATION FOR BID YEAR ${setupData.bidYear}
// Generated: ${new Date().toISOString()}
// ============================================

// INSTRUCTIONS:
// 1. Open your current bidding_final.js file
// 2. Find and replace the HOLIDAYS object (around line 20-40)
// 3. Find and replace GROUP1 and GROUP2 arrays (around line 43-44)
// 4. Update year references throughout the file (search for ${startYear - 1} and ${startYear})

// ============================================
// NEW HOLIDAYS OBJECT - Replace existing HOLIDAYS
// ============================================
${holidaysCode}

// ============================================
// NEW SENIORITY LISTS - Replace existing GROUP1 and GROUP2
// ============================================
${group1Code}
${group2Code}

// ============================================
// HOLIDAY_PATTERN_MAP - Update this section too
// ============================================
    const HOLIDAY_PATTERN_MAP = {
`;
        
        setupData.holidays.forEach(h => {
            const date = new Date(h.date + 'T12:00:00');
            const fullDate = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
            content += `        '${h.abbrev}': { day: ${h.patternDay}, date: '${h.date.replace(/-/g, '-')}', name: '${h.name}', fullDate: '${fullDate}' },\n`;
        });
        
        content += '    };\n';
        
        downloadFile(content, `bidding_config_${setupData.bidYear}.js`, 'text/javascript');
    }
    
    function generateAndDownloadAnnualBidDataJS() {
        let content = `// Annual Bid Data - 12-day patterns for all ${setupData.linePatterns.length} lines
// Generated for bid year ${setupData.bidYear}
const ANNUAL_BID = ${JSON.stringify(setupData.linePatterns, null, 2)};
`;
        
        downloadFile(content, `annual_bid_data_${setupData.bidYear}.js`, 'text/javascript');
    }
    
    function generateAndDownloadBidTimesHTML() {
        const years = setupData.bidYear.split('-');
        const allBidders = [
            ...setupData.ssomList.map(b => ({ ...b, group: 'SSOM' })),
            ...setupData.somList.map(b => ({ ...b, group: 'SOM' }))
        ];
        
        // Calculate bid times
        const startDate = new Date(setupData.bidStartDate + 'T' + setupData.bidStartTime);
        const interval = setupData.bidInterval;
        
        let content = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${setupData.bidYear} Bid Times</title>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); min-height: 100vh; padding: 20px; }
        .container { max-width: 900px; margin: 0 auto; background: white; border-radius: 12px; box-shadow: 0 20px 60px rgba(0,0,0,0.3); overflow: hidden; }
        .header { background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; padding: 30px; text-align: center; }
        .header h1 { font-size: 2.5em; margin-bottom: 10px; }
        .content { padding: 20px; }
        .group-header { background: #667eea; color: white; padding: 15px; font-size: 1.2em; font-weight: bold; margin-top: 20px; border-radius: 8px 8px 0 0; }
        table { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
        th { background: #f8f9fa; padding: 12px; text-align: left; border-bottom: 2px solid #dee2e6; }
        td { padding: 10px 12px; border-bottom: 1px solid #dee2e6; }
        tr:hover { background: #f8f9fa; }
        .rank { font-weight: bold; color: #667eea; }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>${setupData.bidYear} Bid Schedule</h1>
            <p>Starting ${startDate.toLocaleDateString()} at ${setupData.bidStartTime}</p>
        </div>
        <div class="content">
`;
        
        // SSOM Section
        content += `            <div class="group-header">SSOM (${setupData.ssomList.length})</div>
            <table>
                <thead><tr><th>Rank</th><th>Name</th><th>Date</th><th>Time</th></tr></thead>
                <tbody>
`;
        
        let currentTime = new Date(startDate);
        setupData.ssomList.forEach(bidder => {
            const dateStr = currentTime.toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: '2-digit' }).replace(',', '');
            const timeStr = currentTime.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
            content += `                    <tr><td class="rank">${bidder.nbr}</td><td>${bidder.name}</td><td>${dateStr}</td><td>${timeStr}</td></tr>\n`;
            currentTime = new Date(currentTime.getTime() + interval * 60000);
        });
        
        content += `                </tbody>
            </table>
`;
        
        // SOM Section
        content += `            <div class="group-header">SOM (${setupData.somList.length})</div>
            <table>
                <thead><tr><th>Rank</th><th>Name</th><th>Date</th><th>Time</th></tr></thead>
                <tbody>
`;
        
        setupData.somList.forEach(bidder => {
            const dateStr = currentTime.toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: '2-digit' }).replace(',', '');
            const timeStr = currentTime.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
            content += `                    <tr><td class="rank">${bidder.nbr}</td><td>${bidder.name}</td><td>${dateStr}</td><td>${timeStr}</td></tr>\n`;
            currentTime = new Date(currentTime.getTime() + interval * 60000);
        });
        
        content += `                </tbody>
            </table>
        </div>
    </div>
</body>
</html>`;
        
        downloadFile(content, `bid_times_${setupData.bidYear}.html`, 'text/html');
    }
    
    function downloadFile(content, filename, mimeType) {
        const blob = new Blob([content], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }
    
    function confirmClearFirebase() {
        const confirmMsg = '⚠️ DANGER! This will permanently delete:\n\n' +
            '• All bid assignments\n' +
            '• All bid history\n' +
            '• All rollback data\n' +
            '• All confirmations\n\n' +
            'This cannot be undone!\n\n' +
            'Type "DELETE" to confirm:';
        
        const input = prompt(confirmMsg);
        if (input === 'DELETE') {
            clearFirebaseData();
        } else if (input !== null) {
            alert('Cancelled - you must type "DELETE" exactly to confirm.');
        }
    }
    
    async function clearFirebaseData() {
        // Use dynamic Firebase path based on bid year
        const dataPath = (typeof BidYearIntegration !== 'undefined')
            ? BidYearIntegration.getFirebaseDataPath('all')
            : '/bid.json';

        try {
            await fetch(`${FIREBASE_URL}${dataPath}`, {
                method: 'DELETE'
            });
            
            // Clear local data too
            assignments = {};
            confirmations = {};
            bidHistory = {};
            rollbackStack = [];
            
            localStorage.removeItem('polish_bid_assignments_v4');
            localStorage.removeItem('polish_bid_history_backup');
            localStorage.removeItem('polishBidAuditLog');
            
            alert('✓ Firebase data cleared successfully!\n\nThe database is now empty and ready for a new bid year.');
            renderAll();
            
        } catch (err) {
            console.error('Failed to clear Firebase:', err);
            alert('Error clearing Firebase data: ' + err.message);
        }
    }

    // ===========================================
    // ESCALATION MANAGER FUNCTIONS
    // ===========================================
    
    let escalationData = {
        active: false,
        deadlineDate: null,
        deadlineTime: null,
        message: '',
        ssomVacant: [],
        somVacant: [],
        ssomGroup: false,
        somGroup: false,
        newSSOMList: [],
        newSOMList: [],
        newLines: [],
        results: []
    };
    
    // Track vacant lines separately (they show as VACANT but line still exists)
    let vacantLines = {
        ssom: [],  // Line numbers that are vacant
        som: []
    };
    
    function showEscalationManager() {
        document.getElementById('escalationModal').classList.add('show');
        loadEscalationStatus();
    }
    
    function hideEscalationManager() {
        document.getElementById('escalationModal').classList.remove('show');
    }
    
    // Escalation is stored in one shared spot; it is stamped with its bid year
    // so one year's escalation never shows up (or gets acted on) in another year.
    // Older records without a year stamp are still honored.
    function escalationIsForThisYear(data) {
        if (!data || data.bidYear === undefined || typeof BID_CONFIG === 'undefined') return true;
        return Number(data.bidYear) === BID_CONFIG.getBidYear();
    }

    function loadEscalationStatus() {
        // Load escalation state from Firebase if it exists
        fetch(`${FIREBASE_URL}/escalation.json`)
            .then(response => response.json())
            .then(data => {
                if (data && data.active && escalationIsForThisYear(data)) {
                    escalationData = { ...escalationData, ...data };
                    vacantLines = data.vacantLines || { ssom: [], som: [] };
                    updateEscalationStatusDisplay();
                    showEscalationBanner();
                } else {
                    updateEscalationStatusDisplay();
                }
            })
            .catch(err => {
                console.error('Error loading escalation status:', err);
            });
    }
    
    function updateEscalationStatusDisplay() {
        const statusDiv = document.getElementById('escalationCurrentStatus');
        
        if (escalationData.active) {
            let html = `<div style="color:#f39c12; font-weight:bold; margin-bottom:10px;">⚠️ ESCALATION IS ACTIVE</div>`;
            html += `<div style="color:#fff;">Deadline: ${escalationData.deadlineDate} at ${escalationData.deadlineTime}</div>`;
            
            if (vacantLines.ssom.length > 0) {
                html += `<div style="color:#888; margin-top:5px;">SSOM Vacant Lines: <span style="color:#e94560;">${vacantLines.ssom.join(', ')}</span></div>`;
            }
            if (vacantLines.som.length > 0) {
                html += `<div style="color:#888; margin-top:5px;">SOM Vacant Lines: <span style="color:#e94560;">${vacantLines.som.join(', ')}</span></div>`;
            }
            
            statusDiv.innerHTML = html;
        } else {
            statusDiv.innerHTML = '<span style="color:#4ecca3;">No active escalation</span>';
        }
    }
    
    function showEscalationBanner() {
        if (!escalationData.active) return;
        
        const banner = document.getElementById('escalationBanner');
        const details = document.getElementById('escalationBannerDetails');
        
        // Safety check - ensure arrays exist
        const ssomVacant = vacantLines.ssom || [];
        const somVacant = vacantLines.som || [];
        
        let vacantText = [];
        if (ssomVacant.length > 0) {
            vacantText.push(`SSOM Lines: ${ssomVacant.join(', ')}`);
        }
        if (somVacant.length > 0) {
            vacantText.push(`SOM Lines: ${somVacant.join(', ')}`);
        }
        
        let detailsHtml = `<div>Vacant: ${vacantText.join(' | ')}</div>`;
        detailsHtml += `<div style="margin-top:5px;">Deadline: ${escalationData.deadlineDate} at ${escalationData.deadlineTime}</div>`;
        if (escalationData.message) {
            detailsHtml += `<div style="margin-top:5px; font-style:italic;">${escalationData.message}</div>`;
        }
        
        details.innerHTML = detailsHtml;
        banner.style.display = 'block';
    }
    
    function hideEscalationBanner() {
        document.getElementById('escalationBanner').style.display = 'none';
    }
    
    function previewVacancies() {
        const ssomInput = document.getElementById('escalationVacantSSOM').value.trim();
        const somInput = document.getElementById('escalationVacantSOM').value.trim();
        
        const ssomLines = ssomInput ? ssomInput.split(',').map(l => l.trim()).filter(l => l) : [];
        const somLines = somInput ? somInput.split(',').map(l => l.trim()).filter(l => l) : [];
        
        if (ssomLines.length === 0 && somLines.length === 0) {
            alert('Please enter at least one vacant line number.');
            return;
        }
        
        let html = '<div style="color:#4ecca3; font-weight:bold; margin-bottom:10px;">Preview of Vacancies:</div>';
        
        if (ssomLines.length > 0) {
            html += '<div style="margin-bottom:10px;"><strong style="color:#e94560;">SSOM:</strong>';
            ssomLines.forEach(lineNum => {
                // Find who currently has this line
                let currentHolder = 'Unknown';
                for (let key in assignments) {
                    if (key.startsWith('g1-') && assignments[key] === lineNum) {
                        const nbr = parseInt(key.split('-')[1]);
                        const person = GROUP1.find(p => p.nbr === nbr);
                        if (person) currentHolder = person.name;
                        break;
                    }
                }
                html += `<div style="margin-left:15px; color:#ccc;">Line ${lineNum}: Currently held by <span style="color:#f39c12;">${currentHolder}</span> → Will be VACANT</div>`;
            });
            html += '</div>';
        }
        
        if (somLines.length > 0) {
            html += '<div><strong style="color:#e94560;">SOM:</strong>';
            somLines.forEach(lineNum => {
                let currentHolder = 'Unknown';
                for (let key in assignments) {
                    if (key.startsWith('g2-') && assignments[key] === lineNum) {
                        const nbr = parseInt(key.split('-')[1]);
                        const person = GROUP2.find(p => p.nbr === nbr);
                        if (person) currentHolder = person.name;
                        break;
                    }
                }
                html += `<div style="margin-left:15px; color:#ccc;">Line ${lineNum}: Currently held by <span style="color:#f39c12;">${currentHolder}</span> → Will be VACANT</div>`;
            });
            html += '</div>';
        }
        
        document.getElementById('vacancyPreview').innerHTML = html;
        document.getElementById('vacancyPreview').style.display = 'block';
    }
    
    function activateEscalation() {
        const deadlineDate = document.getElementById('escalationDeadlineDate').value;
        const deadlineTime = document.getElementById('escalationDeadlineTime').value;
        const message = document.getElementById('escalationMessage').value.trim();
        const ssomGroup = document.getElementById('escalationSSOM').checked;
        const somGroup = document.getElementById('escalationSOM').checked;
        
        const ssomInput = document.getElementById('escalationVacantSSOM').value.trim();
        const somInput = document.getElementById('escalationVacantSOM').value.trim();
        
        const ssomLines = ssomInput ? ssomInput.split(',').map(l => l.trim()).filter(l => l) : [];
        const somLines = somInput ? somInput.split(',').map(l => l.trim()).filter(l => l) : [];
        
        // Validation
        if (!deadlineDate) {
            alert('Please enter a deadline date.');
            return;
        }
        if (!ssomGroup && !somGroup) {
            alert('Please select at least one group (SSOM or SOM).');
            return;
        }
        if (ssomLines.length === 0 && somLines.length === 0) {
            alert('Please enter at least one vacant line number.');
            return;
        }
        
        const confirmMsg = `Activate Escalation?\n\n` +
            `Deadline: ${deadlineDate} at ${deadlineTime}\n` +
            `SSOM Vacant Lines: ${ssomLines.length > 0 ? ssomLines.join(', ') : 'None'}\n` +
            `SOM Vacant Lines: ${somLines.length > 0 ? somLines.join(', ') : 'None'}\n\n` +
            `This will show a banner to ALL users.`;
        
        if (!confirm(confirmMsg)) return;
        
        // Mark lines as vacant (remove assignment but keep line available)
        ssomLines.forEach(lineNum => {
            for (let key in assignments) {
                if (key.startsWith('g1-') && assignments[key] === lineNum) {
                    delete assignments[key];
                    delete confirmations[key];
                    break;
                }
            }
        });
        
        somLines.forEach(lineNum => {
            for (let key in assignments) {
                if (key.startsWith('g2-') && assignments[key] === lineNum) {
                    delete assignments[key];
                    delete confirmations[key];
                    break;
                }
            }
        });
        
        // Store escalation data
        escalationData = {
            active: true,
            deadlineDate: deadlineDate,
            deadlineTime: deadlineTime,
            message: message,
            ssomGroup: ssomGroup,
            somGroup: somGroup,
            ssomVacant: ssomLines,
            somVacant: somLines,
            newSSOMList: [],
            newSOMList: [],
            newLines: [],
            results: []
        };
        
        vacantLines = {
            ssom: ssomLines,
            som: somLines
        };
        
        // Save to Firebase
        saveEscalationToFirebase();
        saveToCloud();
        
        // Update UI
        showEscalationBanner();
        updateEscalationStatusDisplay();
        renderAll();
        
        alert('✓ Escalation activated!\n\nUsers will now see the escalation banner.');
    }
    
    async function saveEscalationToFirebase() {
        try {
            await fetch(`${FIREBASE_URL}/escalation.json`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ...escalationData,
                    vacantLines: vacantLines,
                    bidYear: typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : undefined
                })
            });
        } catch (err) {
            console.error('Error saving escalation:', err);
        }
    }
    
    async function endEscalation() {
        if (!escalationData.active) {
            alert('No active escalation to end.');
            return;
        }
        
        if (!confirm('End the escalation?\n\nThis will:\n• Remove the escalation banner for all users\n• Clear the vacant lines list\n\nThe seniority list and assignments will NOT be changed.')) {
            return;
        }
        
        try {
            // Delete escalation data from Firebase
            await fetch(`${FIREBASE_URL}/escalation.json`, { method: 'DELETE' });
            
            // Reset local state
            escalationData = { active: false, vacantLines: { ssom: [], som: [] } };
            vacantLines = { ssom: [], som: [] };
            
            // Update UI
            hideEscalationBanner();
            updateEscalationStatusDisplay();
            
            alert('✓ Escalation ended!\n\nThe banner has been removed.');
        } catch (err) {
            console.error('Error ending escalation:', err);
            alert('Error ending escalation: ' + err.message);
        }
    }
    
    function parseEscalationSSOM() {
        const text = document.getElementById('escalationNewSSOM').value.trim();
        if (!text) {
            document.getElementById('escalationSSOMStatus').innerHTML = '<span style="color:#e94560;">Please paste list</span>';
            return;
        }
        
        const lines = text.split('\n').filter(l => l.trim());
        const parsed = [];
        
        lines.forEach((line, index) => {
            const parts = line.split('\t');
            if (parts.length >= 2) {
                const name = parts[1] ? parts[1].trim() : parts[0].trim();
                parsed.push({ nbr: index + 1, name: name });
            } else if (parts[0].trim()) {
                parsed.push({ nbr: index + 1, name: parts[0].trim() });
            }
        });
        
        if (parsed.length > 0) {
            escalationData.newSSOMList = parsed;
            document.getElementById('escalationSSOMStatus').innerHTML = `<span style="color:#4ecca3;">✓ ${parsed.length} people</span>`;
        } else {
            document.getElementById('escalationSSOMStatus').innerHTML = '<span style="color:#e94560;">Parse error</span>';
        }
    }
    
    function parseEscalationSOM() {
        const text = document.getElementById('escalationNewSOM').value.trim();
        if (!text) {
            document.getElementById('escalationSOMStatus').innerHTML = '<span style="color:#e94560;">Please paste list</span>';
            return;
        }
        
        const lines = text.split('\n').filter(l => l.trim());
        const parsed = [];
        
        lines.forEach((line, index) => {
            const parts = line.split('\t');
            if (parts.length >= 2) {
                const name = parts[1] ? parts[1].trim() : parts[0].trim();
                parsed.push({ nbr: index + 1, name: name });
            } else if (parts[0].trim()) {
                parsed.push({ nbr: index + 1, name: parts[0].trim() });
            }
        });
        
        if (parsed.length > 0) {
            escalationData.newSOMList = parsed;
            document.getElementById('escalationSOMStatus').innerHTML = `<span style="color:#4ecca3;">✓ ${parsed.length} people</span>`;
        } else {
            document.getElementById('escalationSOMStatus').innerHTML = '<span style="color:#e94560;">Parse error</span>';
        }
    }
    
    function parseNewLines() {
        const text = document.getElementById('escalationNewLines').value.trim();
        if (!text) {
            document.getElementById('newLinesStatus').innerHTML = '<span style="color:#888;">No new lines</span>';
            escalationData.newLines = [];
            return;
        }
        
        const lines = text.split('\n').filter(l => l.trim());
        const parsed = [];
        
        lines.forEach(line => {
            const parts = line.split('\t');
            if (parts.length >= 14) {
                const lineNbr = parts[0].trim();
                const lineDesc = parts[1].trim();
                const days = parts.slice(2, 14).map(d => d.trim() || '--');
                const colorCode = parseInt(parts[14]) || 8;
                const dayCodes = days.map(d => d === '--' ? 8 : 1);
                
                parsed.push({
                    lineNbr: lineNbr,
                    lineDesc: lineDesc,
                    days: days,
                    dayCodes: dayCodes,
                    lineColorCode: colorCode
                });
            }
        });
        
        if (parsed.length > 0) {
            escalationData.newLines = parsed;
            document.getElementById('newLinesStatus').innerHTML = `<span style="color:#4ecca3;">✓ ${parsed.length} new line(s)</span>`;
        } else {
            document.getElementById('newLinesStatus').innerHTML = '<span style="color:#e94560;">Parse error - need 15 columns</span>';
        }
    }
    
    function parseEscalationResults() {
        const text = document.getElementById('escalationResults').value.trim();
        if (!text) {
            alert('Please paste escalation results.');
            return;
        }
        
        const lines = text.split('\n').filter(l => l.trim());
        const parsed = [];
        const errors = [];
        
        lines.forEach((line, index) => {
            // Support formats: "NAME → Line#" or "NAME -> Line#" or "NAME, Line#"
            let match = line.match(/(.+?)\s*(?:→|->|,)\s*(\d+)/);
            if (match) {
                const name = match[1].trim();
                const lineNum = match[2].trim();
                parsed.push({ name: name, line: lineNum });
            } else {
                errors.push(`Line ${index + 1}: "${line}" - could not parse`);
            }
        });
        
        if (errors.length > 0) {
            document.getElementById('escalationResultsPreview').innerHTML = 
                `<div style="color:#e94560;"><strong>Errors:</strong><br>${errors.join('<br>')}</div>`;
            document.getElementById('escalationResultsPreview').style.display = 'block';
            return;
        }
        
        if (parsed.length > 0) {
            escalationData.results = parsed;
            
            let html = `<div style="color:#4ecca3; font-weight:bold; margin-bottom:10px;">✓ Parsed ${parsed.length} assignment(s):</div>`;
            html += '<table style="width:100%; font-size:12px;">';
            parsed.forEach(r => {
                html += `<tr><td style="color:#fff; padding:3px;">${r.name}</td><td style="color:#888;">→</td><td style="color:#f39c12; padding:3px;">Line ${r.line}</td></tr>`;
            });
            html += '</table>';
            
            document.getElementById('escalationResultsPreview').innerHTML = html;
            document.getElementById('escalationResultsPreview').style.display = 'block';
        }
    }
    
    function showInteractiveAssignment() {
        document.getElementById('interactiveAssignmentModal').classList.add('show');
        generateInteractiveAssignmentUI();
    }
    
    function hideInteractiveAssignment() {
        document.getElementById('interactiveAssignmentModal').classList.remove('show');
    }
    
    function generateInteractiveAssignmentUI() {
        // Get all available lines (not currently assigned)
        const takenLines = Object.values(assignments);
        const allLines = ANNUAL_BID.map(l => l.lineNbr);
        const availableLines = allLines.filter(l => !takenLines.includes(l));
        
        let html = '';
        
        // SSOM Section - filter to only SSOM lines
        if (escalationData.ssomGroup || vacantLines.ssom.length > 0) {
            const ssomList = escalationData.newSSOMList.length > 0 ? escalationData.newSSOMList : GROUP1;
            const ssomAvailable = availableLines.filter(l => l.endsWith('-SSOM'));
            html += '<h4 style="color:#e94560; margin-bottom:10px;">SSOM</h4>';
            html += '<table style="width:100%; margin-bottom:20px;">';
            ssomList.forEach(person => {
                const currentKey = 'g1-' + person.nbr;
                const currentLine = assignments[currentKey] || '';
                const currentDisplay = getDisplayNumber(currentLine);

                html += `<tr style="border-bottom:1px solid #333;">
                    <td style="padding:5px; color:#888;">#${person.nbr}</td>
                    <td style="padding:5px; color:#fff;">${person.name}</td>
                    <td style="padding:5px;">
                        <select id="interactive-g1-${person.nbr}" style="padding:5px; background:#16213e; color:#fff; border:1px solid #4ecca3; border-radius:3px;">
                            <option value="">-- No Change --</option>
                            <option value="${currentLine}" ${currentLine ? 'selected' : ''}>${currentLine ? 'Line ' + currentDisplay + ' (current)' : ''}</option>
                            ${ssomAvailable.map(l => `<option value="${l}">Line ${getDisplayNumber(l)}</option>`).join('')}
                            ${vacantLines.ssom.map(l => `<option value="${l}" style="color:#f39c12;">Line ${getDisplayNumber(l)} (VACANT)</option>`).join('')}
                        </select>
                    </td>
                </tr>`;
            });
            html += '</table>';
        }

        // SOM Section - filter to only SOM lines
        if (escalationData.somGroup || vacantLines.som.length > 0) {
            const somList = escalationData.newSOMList.length > 0 ? escalationData.newSOMList : GROUP2;
            const somAvailable = availableLines.filter(l => l.endsWith('-SOM'));
            html += '<h4 style="color:#e94560; margin-bottom:10px;">SOM</h4>';
            html += '<table style="width:100%; margin-bottom:20px;">';
            somList.forEach(person => {
                const currentKey = 'g2-' + person.nbr;
                const currentLine = assignments[currentKey] || '';
                const currentDisplay = getDisplayNumber(currentLine);

                html += `<tr style="border-bottom:1px solid #333;">
                    <td style="padding:5px; color:#888;">#${person.nbr}</td>
                    <td style="padding:5px; color:#fff;">${person.name}</td>
                    <td style="padding:5px;">
                        <select id="interactive-g2-${person.nbr}" style="padding:5px; background:#16213e; color:#fff; border:1px solid #4ecca3; border-radius:3px;">
                            <option value="">-- No Change --</option>
                            <option value="${currentLine}" ${currentLine ? 'selected' : ''}>${currentLine ? 'Line ' + currentDisplay + ' (current)' : ''}</option>
                            ${somAvailable.map(l => `<option value="${l}">Line ${getDisplayNumber(l)}</option>`).join('')}
                            ${vacantLines.som.map(l => `<option value="${l}" style="color:#f39c12;">Line ${getDisplayNumber(l)} (VACANT)</option>`).join('')}
                        </select>
                    </td>
                </tr>`;
            });
            html += '</table>';
        }
        
        document.getElementById('interactiveAssignmentContent').innerHTML = html;
    }
    
    function applyInteractiveAssignments() {
        const results = [];
        
        // Collect SSOM changes
        const ssomList = escalationData.newSSOMList.length > 0 ? escalationData.newSSOMList : GROUP1;
        ssomList.forEach(person => {
            const select = document.getElementById(`interactive-g1-${person.nbr}`);
            if (select && select.value) {
                results.push({ key: 'g1-' + person.nbr, name: person.name, line: select.value });
            }
        });
        
        // Collect SOM changes
        const somList = escalationData.newSOMList.length > 0 ? escalationData.newSOMList : GROUP2;
        somList.forEach(person => {
            const select = document.getElementById(`interactive-g2-${person.nbr}`);
            if (select && select.value) {
                results.push({ key: 'g2-' + person.nbr, name: person.name, line: select.value });
            }
        });
        
        // Check for duplicates
        const lineAssignments = results.map(r => r.line);
        const duplicates = lineAssignments.filter((l, i) => lineAssignments.indexOf(l) !== i);
        
        if (duplicates.length > 0) {
            alert(`Duplicate line assignments detected: ${[...new Set(duplicates)].join(', ')}\n\nPlease fix before applying.`);
            return;
        }
        
        // Store results
        escalationData.results = results.map(r => ({ name: r.name, line: r.line, key: r.key }));
        
        hideInteractiveAssignment();
        
        // Show preview
        let html = `<div style="color:#4ecca3; font-weight:bold; margin-bottom:10px;">✓ ${results.length} assignment(s) ready to apply:</div>`;
        html += '<table style="width:100%; font-size:12px;">';
        results.forEach(r => {
            html += `<tr><td style="color:#fff; padding:3px;">${r.name}</td><td style="color:#888;">→</td><td style="color:#f39c12; padding:3px;">Line ${r.line}</td></tr>`;
        });
        html += '</table>';
        
        document.getElementById('escalationResultsPreview').innerHTML = html;
        document.getElementById('escalationResultsPreview').style.display = 'block';
    }
    
    function applyEscalationChanges() {
        if (escalationData.results.length === 0) {
            alert('No results to apply. Please parse results or use interactive assignment first.');
            return;
        }
        
        const confirmMsg = `Apply Escalation Changes?\n\n` +
            `${escalationData.results.length} assignment(s) will be updated.\n` +
            `${escalationData.newSSOMList.length > 0 ? 'SSOM seniority list will be updated.\n' : ''}` +
            `${escalationData.newSOMList.length > 0 ? 'SOM seniority list will be updated.\n' : ''}` +
            `${escalationData.newLines.length > 0 ? escalationData.newLines.length + ' new line(s) will be added.\n' : ''}` +
            `\nThe escalation banner will be removed.`;
        
        if (!confirm(confirmMsg)) return;
        
        // Apply assignment results
        escalationData.results.forEach(result => {
            if (result.key) {
                // From interactive assignment
                assignments[result.key] = result.line;
            } else {
                // From paste format - find the person
                let found = false;
                
                // Check SSOM
                const ssomList = escalationData.newSSOMList.length > 0 ? escalationData.newSSOMList : GROUP1;
                ssomList.forEach(person => {
                    if (person.name === result.name) {
                        assignments['g1-' + person.nbr] = result.line;
                        found = true;
                    }
                });
                
                // Check SOM
                if (!found) {
                    const somList = escalationData.newSOMList.length > 0 ? escalationData.newSOMList : GROUP2;
                    somList.forEach(person => {
                        if (person.name === result.name) {
                            assignments['g2-' + person.nbr] = result.line;
                            found = true;
                        }
                    });
                }
                
                if (!found) {
                    console.warn(`Could not find person: ${result.name}`);
                }
            }
        });
        
        // Clear escalation state
        escalationData.active = false;
        vacantLines = { ssom: [], som: [] };
        
        // Clear Firebase escalation
        fetch(`${FIREBASE_URL}/escalation.json`, { method: 'DELETE' });
        
        // Save assignments
        saveToCloud();
        
        // Hide banner
        hideEscalationBanner();
        
        // Update UI
        updateEscalationStatusDisplay();
        renderAll();
        
        alert('✓ Escalation completed successfully!\n\n' +
            `${escalationData.results.length} assignment(s) updated.\n\n` +
            'Remember to:\n' +
            '1. Update seniority lists in the code if needed\n' +
            '2. Export to ASCENT');
        
        // Reset escalation data
        escalationData = {
            active: false,
            deadlineDate: null,
            deadlineTime: null,
            message: '',
            ssomVacant: [],
            somVacant: [],
            ssomGroup: false,
            somGroup: false,
            newSSOMList: [],
            newSOMList: [],
            newLines: [],
            results: []
        };
    }
    
    function cancelEscalation() {
        if (!confirm('Cancel the escalation?\n\nThis will remove the banner but will NOT restore the vacated line assignments.')) {
            return;
        }
        
        // Clear escalation state
        escalationData.active = false;
        vacantLines = { ssom: [], som: [] };
        
        // Clear Firebase escalation
        fetch(`${FIREBASE_URL}/escalation.json`, { method: 'DELETE' });
        
        // Hide banner
        hideEscalationBanner();
        
        // Update UI
        updateEscalationStatusDisplay();
        
        alert('Escalation cancelled.');
    }
    
    // Check for active escalation on page load
    function checkEscalationOnLoad() {
        console.log('ESCALATION CHECK: Function called');
        fetch(`${FIREBASE_URL}/escalation.json`)
            .then(response => response.json())
            .then(data => {
                console.log('ESCALATION CHECK: Data received:', data);
                if (data && data.active && !escalationIsForThisYear(data)) {
                    console.log(`ESCALATION CHECK: Active escalation belongs to bid year ${data.bidYear}, not this one - ignored`);
                } else if (data && data.active) {
                    console.log('ESCALATION CHECK: Active! Showing banner...');
                    escalationData = { ...escalationData, ...data };
                    vacantLines = data.vacantLines || { ssom: [], som: [] };
                    showEscalationBanner();
                } else {
                    console.log('ESCALATION CHECK: Not active or no data');
                }
            })
            .catch(err => {
                console.error('Error checking escalation:', err);
            });
    }
    
    // ===========================================
    // ESCALATION FILE DOWNLOAD FUNCTIONS
    // ===========================================
    
    function downloadAllEscalationFiles() {
        // Determine which seniority lists to use
        const ssomList = escalationData.newSSOMList.length > 0 ? escalationData.newSSOMList : GROUP1;
        const somList = escalationData.newSOMList.length > 0 ? escalationData.newSOMList : GROUP2;
        
        if (escalationData.newSSOMList.length === 0 && escalationData.newSOMList.length === 0) {
            if (!confirm('No new seniority lists have been parsed.\n\nDownload files with CURRENT seniority lists?\n\n(If you want updated lists, paste them in Step 3 first and click Parse)')) {
                return;
            }
        }
        
        const statusDiv = document.getElementById('escalationFilesStatus');
        statusDiv.innerHTML = '<span style="color:#f39c12;">Generating files...</span>';
        
        try {
            // Generate all 4 files
            downloadEscalationBiddingFinalJS(ssomList, somList);
            setTimeout(() => downloadEscalationBidConfirmationHTML(ssomList, somList), 300);
            setTimeout(() => downloadEscalationBidTimesHTML(ssomList, somList), 600);
            setTimeout(() => downloadEscalationSwapBuilderHTML(ssomList, somList), 900);
            
            setTimeout(() => {
                statusDiv.innerHTML = `<span style="color:#4ecca3;">✓ 4 files downloaded!</span>
                    <div style="margin-top:10px; color:#888; font-size:11px;">
                        <strong>Files to upload to GitHub:</strong><br>
                        1. bidding_final.js<br>
                        2. bid_confirmation.html<br>
                        3. bid_times.html<br>
                        4. swap_builder.html
                    </div>`;
            }, 1200);
            
        } catch (err) {
            statusDiv.innerHTML = `<span style="color:#e94560;">Error: ${err.message}</span>`;
        }
    }
    
    function downloadEscalationBiddingFinalJS(ssomList, somList) {
        // We need to create a modified version with the new GROUP1 and GROUP2
        // This is a simplified approach - generates just the key changes needed
        
        const group1JSON = JSON.stringify(ssomList);
        const group2JSON = JSON.stringify(somList);
        
        const content = `// ===========================================
// ESCALATION UPDATE - Seniority List Changes
// Generated: ${new Date().toISOString()}
// ===========================================
// 
// INSTRUCTIONS:
// 1. Open your current bidding_final.js file
// 2. Find the GROUP1 line (around line 43) and replace it with:

    const GROUP1 = ${group1JSON};

// 3. Find the GROUP2 line (around line 44) and replace it with:

    const GROUP2 = ${group2JSON};

// 4. Save and upload to GitHub
//
// SSOM Count: ${ssomList.length}
// SOM Count: ${somList.length}
// ===========================================
`;
        
        downloadFile(content, 'ESCALATION_bidding_final_UPDATE.js', 'text/javascript');
    }
    
    function downloadEscalationBidConfirmationHTML(ssomList, somList) {
        const group1JSON = JSON.stringify(ssomList);
        const group2JSON = JSON.stringify(somList);
        
        const content = `<!-- ===========================================
     ESCALATION UPDATE - bid_confirmation.html
     Generated: ${new Date().toISOString()}
     ===========================================
     
     INSTRUCTIONS:
     1. Open your current bid_confirmation.html file
     2. Find the GROUP1 line (search for "const GROUP1") and replace it with:
-->

        const GROUP1 = ${group1JSON};

<!-- 3. Find the GROUP2 line (search for "const GROUP2") and replace it with: -->

        const GROUP2 = ${group2JSON};

<!-- 
     4. Save and upload to GitHub
     
     SSOM Count: ${ssomList.length}
     SOM Count: ${somList.length}
-->
`;
        
        downloadFile(content, 'ESCALATION_bid_confirmation_UPDATE.html', 'text/html');
    }
    
    function downloadEscalationBidTimesHTML(ssomList, somList) {
        // Generate the full bid times HTML structure
        // Use current bid settings or defaults
        const bidYear = typeof BID_CONFIG !== 'undefined' ? BID_CONFIG.getBidYear() : 2026;
        const bidStartDate = escalationData.bidStartDate || `${bidYear}-01-06`;
        const bidStartTime = escalationData.bidStartTime || '05:00';
        const interval = escalationData.bidInterval || 10;

        let content = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${bidYear}-${bidYear + 1} Bid Times (Updated)</title>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); min-height: 100vh; padding: 20px; }
        .container { max-width: 900px; margin: 0 auto; background: white; border-radius: 12px; box-shadow: 0 20px 60px rgba(0,0,0,0.3); overflow: hidden; }
        .header { background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; padding: 30px; text-align: center; }
        .header h1 { font-size: 2.5em; margin-bottom: 10px; }
        .header p { font-size: 1.1em; opacity: 0.9; }
        .info-banner { background: #f7fafc; padding: 20px; border-bottom: 2px solid #e2e8f0; text-align: center; color: #4a5568; }
        .content { padding: 20px; }
        .group-section { margin-bottom: 30px; }
        .group-header { background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; padding: 15px 20px; font-size: 1.3em; font-weight: bold; border-radius: 8px 8px 0 0; }
        .bid-table { border: 1px solid #e2e8f0; border-top: none; border-radius: 0 0 8px 8px; overflow: hidden; }
        .bid-table-row { display: grid; grid-template-columns: 50px 1fr 150px; border-bottom: 1px solid #e2e8f0; }
        .bid-table-row:last-child { border-bottom: none; }
        .bid-table-row:nth-child(even) { background: #f7fafc; }
        .bid-table-row > div { padding: 12px 15px; }
        .nbr { font-weight: bold; color: #667eea; text-align: center; }
        .name { font-weight: 500; }
        .bid-time { color: #e53e3e; font-weight: bold; text-align: right; }
        .vacant { color: #a0aec0; font-style: italic; }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>${bidYear}-${bidYear + 1} Polish Bid Schedule</h1>
            <p>Official Bid Times (Updated after Escalation)</p>
        </div>
        <div class="info-banner">
            <strong>Bid Start:</strong> ${bidStartDate} at ${bidStartTime} | <strong>Interval:</strong> ${interval} minutes
        </div>
        <div class="content">
            <div class="group-section">
                <div class="group-header">SSOM (${ssomList.length} bidders)</div>
                <div class="bid-table">
`;
        
        // Generate SSOM rows
        let currentTime = new Date(bidStartDate + 'T' + bidStartTime);
        ssomList.forEach(person => {
            const timeStr = currentTime.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
            const dateStr = currentTime.toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: '2-digit' }).replace(/ /g, '').replace(',', '');
            const isVacant = person.name === '(VACANT)';
            
            content += `                    <div class="bid-table-row">
                        <div class="nbr">${person.nbr}</div>
                        <div class="name${isVacant ? ' vacant' : ''}">${person.name}</div>
                        <div class="bid-time">${timeStr} ${dateStr}</div>
                    </div>
`;
            currentTime = new Date(currentTime.getTime() + interval * 60000);
        });
        
        content += `                </div>
            </div>
            <div class="group-section">
                <div class="group-header">SOM (${somList.length} bidders)</div>
                <div class="bid-table">
`;
        
        // Generate SOM rows
        somList.forEach(person => {
            const timeStr = currentTime.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
            const dateStr = currentTime.toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: '2-digit' }).replace(/ /g, '').replace(',', '');
            const isVacant = person.name === '(VACANT)';
            
            content += `                    <div class="bid-table-row">
                        <div class="nbr">${person.nbr}</div>
                        <div class="name${isVacant ? ' vacant' : ''}">${person.name}</div>
                        <div class="bid-time">${timeStr} ${dateStr}</div>
                    </div>
`;
            currentTime = new Date(currentTime.getTime() + interval * 60000);
        });
        
        content += `                </div>
            </div>
        </div>
    </div>
</body>
</html>`;
        
        downloadFile(content, 'ESCALATION_bid_times.html', 'text/html');
    }
    
    function downloadEscalationSwapBuilderHTML(ssomList, somList) {
        const group1JSON = JSON.stringify(ssomList);
        const group2JSON = JSON.stringify(somList);
        
        const content = `<!-- ===========================================
     ESCALATION UPDATE - swap_builder.html
     Generated: ${new Date().toISOString()}
     ===========================================
     
     INSTRUCTIONS:
     1. Open your current swap_builder.html file
     2. Find the GROUP1 line (search for "var GROUP1") and replace it with:
-->

        var GROUP1 = ${group1JSON};

<!-- 3. Find the GROUP2 line (search for "var GROUP2") and replace it with: -->

        var GROUP2 = ${group2JSON};

<!-- 
     4. Save and upload to GitHub
     
     SSOM Count: ${ssomList.length}
     SOM Count: ${somList.length}
-->
`;
        
        downloadFile(content, 'ESCALATION_swap_builder_UPDATE.html', 'text/html');
    }

    // ==========================================
    // COLOR MANAGER FUNCTIONS
    // ==========================================

    // Default colors for reference
    const DEFAULT_COLOR_MAP = {
        1: '#FFC000',  // SSOM desks (gold)
        2: '#00FFFF',  // SOM Group 1 (cyan)
        3: '#00B0F0',  // SOM Group 2 (light blue)
        4: '#FF0000',  // SOM Group 3 (red)
        5: '#FFCCFF',  // SOM Group 4 (pink)
        6: '#C0C0C0',  // M18 desks (silver)
        7: '#FFFF00',  // Relief (yellow)
        8: '#00FF00',  // Off (green)
        9: '#FF66FF',  // A10O (magenta)
        99: '#7030A0'  // Mixed (purple)
    };

    // Default desk group labels for reference
    const DEFAULT_DESK_GROUP_LABELS = {
        1: 'SSOM Desks (E05A, A06M, A09Z, P12B)',
        2: 'SOM Group 1 (A06C, A09D, P12E)',
        3: 'SOM Group 2 (A06F, P12H, P12G)',
        4: 'SOM Group 3 (A06J, P12K)',
        5: 'SOM Group 4 (A06N-Y)',
        6: 'M18 Desks (M18M-Y)'
    };

    const DEFAULT_SPECIAL_COLOR_LABELS = {
        7: 'Relief (XX, XXX)',
        8: 'Off Days (--)',
        9: 'A10O Desk',
        99: 'Mixed Lines'
    };

    // Current labels (can be customized by admin)
    let DESK_GROUP_LABELS = { ...DEFAULT_DESK_GROUP_LABELS };
    let SPECIAL_COLOR_LABELS = { ...DEFAULT_SPECIAL_COLOR_LABELS };
    let customGroupLabels = {};  // Stores ALL custom label overrides { code: 'label' }

    // Load saved colors on startup - tries Firebase first, then localStorage
    async function loadColorSettings() {
        try {
            // Try Firebase first (shared across all users)
            const colorPath = (typeof BidYearIntegration !== 'undefined')
                ? BidYearIntegration.getFirebaseDataPath('colorSettings')
                : '/colorSettings.json';

            const response = await fetch(`${FIREBASE_URL}${colorPath}`);
            if (response.ok) {
                const settings = await response.json();
                if (settings && typeof settings === 'object') {
                    Object.keys(settings).forEach(key => {
                        const code = parseInt(key);
                        if (!isNaN(code) && settings[key]) {
                            COLOR_MAP[code] = settings[key];
                        }
                    });
                    console.log('[ColorManager] Loaded color settings from Firebase');
                    // Cache to localStorage
                    localStorage.setItem('bidColorSettings', JSON.stringify(COLOR_MAP));
                    return;
                }
            }
        } catch (e) {
            console.warn('[ColorManager] Firebase load failed, trying localStorage:', e.message);
        }

        // Fallback to localStorage
        try {
            const saved = localStorage.getItem('bidColorSettings');
            if (saved) {
                const settings = JSON.parse(saved);
                Object.keys(settings).forEach(key => {
                    const code = parseInt(key);
                    if (!isNaN(code) && settings[key]) {
                        COLOR_MAP[code] = settings[key];
                    }
                });
                console.log('[ColorManager] Loaded color settings from localStorage');
            }
        } catch (e) {
            console.warn('[ColorManager] Could not load color settings:', e);
        }
    }

    // Save colors to Firebase (admin only) and localStorage
    async function saveColorSettings() {
        // Always save to localStorage as cache
        try {
            localStorage.setItem('bidColorSettings', JSON.stringify(COLOR_MAP));
        } catch (e) {
            console.warn('[ColorManager] localStorage save failed:', e);
        }

        // Save to Firebase if admin
        if (!isAdmin) {
            console.log('[ColorManager] Not admin, skipping Firebase save');
            return;
        }

        try {
            const colorPath = (typeof BidYearIntegration !== 'undefined')
                ? BidYearIntegration.getFirebaseDataPath('colorSettings')
                : '/colorSettings.json';

            const response = await fetch(`${FIREBASE_URL}${colorPath}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(COLOR_MAP)
            });

            if (response.ok) {
                console.log('[ColorManager] Saved color settings to Firebase');
            } else {
                throw new Error('Firebase save failed');
            }
        } catch (e) {
            console.warn('[ColorManager] Could not save to Firebase:', e);
            alert('Colors saved locally. Firebase sync failed - changes may not persist for other users.');
        }
    }

    // Load custom groups from Firebase
    async function loadCustomGroups() {
        try {
            const groupsPath = (typeof BidYearIntegration !== 'undefined')
                ? BidYearIntegration.getFirebaseDataPath('customGroups')
                : '/customGroups.json';

            const response = await fetch(`${FIREBASE_URL}${groupsPath}`);
            if (response.ok) {
                const groups = await response.json();
                if (groups && typeof groups === 'object') {
                    customGroups = groups;
                    // Apply custom group colors to COLOR_MAP
                    Object.keys(customGroups).forEach(code => {
                        const numCode = parseInt(code);
                        if (customGroups[code].color) {
                            COLOR_MAP[numCode] = customGroups[code].color;
                        }
                    });
                    console.log('[ColorManager] Loaded custom groups from Firebase');
                    localStorage.setItem('bidCustomGroups', JSON.stringify(customGroups));
                    return;
                }
            }
        } catch (e) {
            console.warn('[ColorManager] Firebase custom groups load failed:', e.message);
        }

        // Fallback to localStorage
        try {
            const saved = localStorage.getItem('bidCustomGroups');
            if (saved) {
                customGroups = JSON.parse(saved);
                Object.keys(customGroups).forEach(code => {
                    const numCode = parseInt(code);
                    if (customGroups[code].color) {
                        COLOR_MAP[numCode] = customGroups[code].color;
                    }
                });
                console.log('[ColorManager] Loaded custom groups from localStorage');
            }
        } catch (e) {
            console.warn('[ColorManager] Could not load custom groups:', e);
        }
    }

    // Save custom groups to Firebase (admin only) and localStorage
    async function saveCustomGroups() {
        // Always save to localStorage as cache
        try {
            localStorage.setItem('bidCustomGroups', JSON.stringify(customGroups));
        } catch (e) {
            console.warn('[ColorManager] localStorage custom groups save failed:', e);
        }

        // Save to Firebase if admin
        if (!isAdmin) {
            console.log('[ColorManager] Not admin, skipping Firebase custom groups save');
            return;
        }

        try {
            const groupsPath = (typeof BidYearIntegration !== 'undefined')
                ? BidYearIntegration.getFirebaseDataPath('customGroups')
                : '/customGroups.json';

            const response = await fetch(`${FIREBASE_URL}${groupsPath}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(customGroups)
            });

            if (response.ok) {
                console.log('[ColorManager] Saved custom groups to Firebase');
            } else {
                throw new Error('Firebase save failed');
            }
        } catch (e) {
            console.warn('[ColorManager] Could not save custom groups to Firebase:', e);
            alert('Custom groups saved locally. Firebase sync failed.');
        }
    }

    // Load group labels from Firebase
    async function loadGroupLabels() {
        try {
            const labelsPath = (typeof BidYearIntegration !== 'undefined')
                ? BidYearIntegration.getFirebaseDataPath('groupLabels')
                : '/groupLabels.json';

            const response = await fetch(`${FIREBASE_URL}${labelsPath}`);
            if (response.ok) {
                const labels = await response.json();
                if (labels && typeof labels === 'object') {
                    customGroupLabels = labels;
                    // Apply to desk group labels
                    Object.keys(labels).forEach(code => {
                        const numCode = parseInt(code);
                        if (numCode >= 1 && numCode <= 6) {
                            DESK_GROUP_LABELS[numCode] = labels[code];
                        } else if ([7, 8, 9, 99].includes(numCode)) {
                            SPECIAL_COLOR_LABELS[numCode] = labels[code];
                        }
                    });
                    console.log('[ColorManager] Loaded group labels from Firebase');
                    localStorage.setItem('bidGroupLabels', JSON.stringify(customGroupLabels));
                    return;
                }
            }
        } catch (e) {
            console.warn('[ColorManager] Firebase group labels load failed:', e.message);
        }

        // Fallback to localStorage
        try {
            const saved = localStorage.getItem('bidGroupLabels');
            if (saved) {
                customGroupLabels = JSON.parse(saved);
                Object.keys(customGroupLabels).forEach(code => {
                    const numCode = parseInt(code);
                    if (numCode >= 1 && numCode <= 6) {
                        DESK_GROUP_LABELS[numCode] = customGroupLabels[code];
                    } else if ([7, 8, 9, 99].includes(numCode)) {
                        SPECIAL_COLOR_LABELS[numCode] = customGroupLabels[code];
                    }
                });
                console.log('[ColorManager] Loaded group labels from localStorage');
            }
        } catch (e) {
            console.warn('[ColorManager] Could not load group labels:', e);
        }
    }

    // Save group labels to Firebase (admin only) and localStorage
    async function saveGroupLabels() {
        // Always save to localStorage as cache
        try {
            localStorage.setItem('bidGroupLabels', JSON.stringify(customGroupLabels));
        } catch (e) {
            console.warn('[ColorManager] localStorage group labels save failed:', e);
        }

        // Save to Firebase if admin
        if (!isAdmin) {
            console.log('[ColorManager] Not admin, skipping Firebase group labels save');
            return;
        }

        try {
            const labelsPath = (typeof BidYearIntegration !== 'undefined')
                ? BidYearIntegration.getFirebaseDataPath('groupLabels')
                : '/groupLabels.json';

            const response = await fetch(`${FIREBASE_URL}${labelsPath}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(customGroupLabels)
            });

            if (response.ok) {
                console.log('[ColorManager] Saved group labels to Firebase');
            } else {
                throw new Error('Firebase save failed');
            }
        } catch (e) {
            console.warn('[ColorManager] Could not save group labels to Firebase:', e);
            alert('Group labels saved locally. Firebase sync failed.');
        }
    }

    // Update a group label
    async function updateGroupLabel(code, newLabel) {
        customGroupLabels[code] = newLabel;

        // Update the appropriate label object
        if (code >= 1 && code <= 6) {
            DESK_GROUP_LABELS[code] = newLabel;
        } else if ([7, 8, 9, 99].includes(code)) {
            SPECIAL_COLOR_LABELS[code] = newLabel;
        }

        await saveGroupLabels();
        renderColorLists();
        renderDeskAssignments();
    }

    // Add a new custom group
    async function addNewGroup() {
        // Find next available group number (start at 10, skip 99)
        let nextCode = 10;
        const existingCodes = [
            ...DEFAULT_GROUP_OPTIONS.map(o => o.value),
            ...Object.keys(customGroups).map(k => parseInt(k)),
            99  // Reserved
        ];

        while (existingCodes.includes(nextCode) || nextCode === 99) {
            nextCode++;
        }

        const label = prompt(`Enter a label for the new group (Group ${nextCode}):`, `Group ${nextCode} - New`);
        if (!label) return;

        const color = prompt('Enter a hex color (e.g., #FF5500):', '#808080');
        if (!color || !/^#[0-9A-Fa-f]{6}$/.test(color)) {
            alert('Invalid color format. Please use #RRGGBB format.');
            return;
        }

        // Add to custom groups
        customGroups[nextCode] = {
            label: label,
            color: color
        };

        // Add to COLOR_MAP
        COLOR_MAP[nextCode] = color;

        // Save everything
        await saveCustomGroups();
        await saveColorSettings();

        // Re-render
        renderColorLists();

        alert(`Group ${nextCode} created! You can now assign desks to it in the Desk Assignments tab.`);
    }

    // Delete a custom group
    async function deleteCustomGroup(code) {
        if (!customGroups[code]) {
            alert('Cannot delete a default group.');
            return;
        }

        if (!confirm(`Delete Group ${code} (${customGroups[code].label})? Desks assigned to this group will need to be reassigned.`)) {
            return;
        }

        delete customGroups[code];
        delete COLOR_MAP[code];

        await saveCustomGroups();
        await saveColorSettings();

        renderColorLists();
        alert('Group deleted.');
    }

    // Show color manager modal
    function showColorManager() {
        document.getElementById('colorManagerModal').style.display = 'flex';
        renderColorLists();
    }

    // Hide color manager modal
    function hideColorManager() {
        document.getElementById('colorManagerModal').style.display = 'none';
    }

    // Render color lists in the modal
    function renderColorLists() {
        // Desk groups (1-6)
        const deskList = document.getElementById('deskColorList');
        deskList.innerHTML = '';
        [1, 2, 3, 4, 5, 6].forEach(code => {
            deskList.appendChild(createColorRow(code, DESK_GROUP_LABELS[code] || `Group ${code}`));
        });

        // Special colors (7, 8, 9, 99)
        const specialList = document.getElementById('specialColorList');
        specialList.innerHTML = '';
        [7, 8, 9, 99].forEach(code => {
            specialList.appendChild(createColorRow(code, SPECIAL_COLOR_LABELS[code] || `Code ${code}`));
        });

        // Custom groups (admin-created)
        const dynamicList = document.getElementById('dynamicColorList');
        dynamicList.innerHTML = '';

        const customCodes = Object.keys(customGroups).map(k => parseInt(k)).sort((a,b) => a-b);
        if (customCodes.length > 0) {
            customCodes.forEach(code => {
                const group = customGroups[code];
                dynamicList.appendChild(createColorRow(code, group.label || `Group ${code}`, false, true));
            });
        } else {
            dynamicList.innerHTML = '<p style="color:#666; font-size:11px;">No custom groups yet</p>';
        }

        // Add "Add New Group" button (admin only)
        if (isAdmin) {
            const addBtn = document.createElement('button');
            addBtn.textContent = '+ Add New Group';
            addBtn.style.cssText = 'margin-top:10px; padding:8px 16px; background:#4ecca3; color:#1a1a2e; border:none; border-radius:5px; cursor:pointer; font-weight:bold; width:100%;';
            addBtn.onclick = addNewGroup;
            dynamicList.appendChild(addBtn);
        }
    }

    // Create a single color row
    function createColorRow(code, label, isDynamic = false, isCustom = false) {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex; align-items:center; gap:10px; padding:8px; background:#1a1a2e; border-radius:5px;';

        const currentColor = isDynamic
            ? (window.DYNAMIC_COLOR_MAP && window.DYNAMIC_COLOR_MAP[code]) || '#888'
            : COLOR_MAP[code] || '#888';

        // Color picker
        const colorInput = document.createElement('input');
        colorInput.type = 'color';
        colorInput.value = currentColor;
        colorInput.style.cssText = 'width:40px; height:30px; border:none; cursor:pointer; border-radius:4px;';
        colorInput.onchange = function() {
            updateColor(code, this.value, isDynamic, isCustom);
        };
        row.appendChild(colorInput);

        // Label (clickable for admins to edit)
        const labelSpan = document.createElement('span');
        labelSpan.style.cssText = 'flex:1; font-size:12px; color:#ccc;' + (isAdmin ? ' cursor:pointer;' : '');
        labelSpan.textContent = label;
        labelSpan.title = isAdmin ? 'Click to rename' : '';
        if (isAdmin) {
            labelSpan.onclick = function() {
                const newLabel = prompt(`Rename Group ${code}:`, label);
                if (newLabel && newLabel.trim() && newLabel !== label) {
                    if (isCustom) {
                        // Update custom group label
                        customGroups[code].label = newLabel.trim();
                        saveCustomGroups();
                        renderColorLists();
                        renderDeskAssignments();
                    } else {
                        // Update standard group label
                        updateGroupLabel(code, newLabel.trim());
                    }
                }
            };
        }
        row.appendChild(labelSpan);

        // Edit icon for admins
        if (isAdmin) {
            const editIcon = document.createElement('span');
            editIcon.textContent = '✎';
            editIcon.style.cssText = 'color:#888; cursor:pointer; font-size:14px;';
            editIcon.title = 'Rename';
            editIcon.onclick = labelSpan.onclick;
            row.appendChild(editIcon);
        }

        // Hex value
        const hexSpan = document.createElement('span');
        hexSpan.style.cssText = 'font-family:monospace; font-size:11px; color:#4ecca3;';
        hexSpan.textContent = currentColor;
        row.appendChild(hexSpan);

        // Delete button for custom groups (admin only)
        if (isCustom && isAdmin) {
            const deleteBtn = document.createElement('button');
            deleteBtn.textContent = 'X';
            deleteBtn.style.cssText = 'padding:4px 8px; background:#e74c3c; color:white; border:none; border-radius:4px; cursor:pointer; font-size:11px;';
            deleteBtn.onclick = function() {
                deleteCustomGroup(code);
            };
            row.appendChild(deleteBtn);
        }

        return row;
    }

    // Update a color
    async function updateColor(code, newColor, isDynamic = false, isCustom = false) {
        if (isDynamic) {
            if (typeof window.DYNAMIC_COLOR_MAP !== 'undefined') {
                window.DYNAMIC_COLOR_MAP[code] = newColor;
            }
        } else {
            COLOR_MAP[code] = newColor;
        }

        // Also update custom group color if this is a custom group
        if (isCustom && customGroups[code]) {
            customGroups[code].color = newColor;
            await saveCustomGroups();
        }

        await saveColorSettings();
        renderColorLists(); // Refresh to show new hex value
        renderAll(); // Re-render the main UI with new colors
    }

    // Reset colors to defaults
    function resetColorsToDefault() {
        if (!confirm('Reset all colors to defaults? This cannot be undone.')) return;

        Object.keys(DEFAULT_COLOR_MAP).forEach(key => {
            COLOR_MAP[parseInt(key)] = DEFAULT_COLOR_MAP[parseInt(key)];
        });

        saveColorSettings();
        renderColorLists();
        renderAll();

        alert('Colors reset to defaults!');
    }

    // Export color settings as JSON
    function exportColorSettings() {
        const settings = {
            colorMap: { ...COLOR_MAP },
            dynamicColorMap: typeof window.DYNAMIC_COLOR_MAP !== 'undefined' ? { ...window.DYNAMIC_COLOR_MAP } : {},
            exportedAt: new Date().toISOString()
        };

        const json = JSON.stringify(settings, null, 2);
        navigator.clipboard.writeText(json).then(() => {
            alert('Color settings copied to clipboard!');
        }).catch(() => {
            // Fallback: show in a prompt
            prompt('Copy these settings:', json);
        });
    }

    // Show import area
    function importColorSettings() {
        const importArea = document.getElementById('colorImportArea');
        importArea.style.display = importArea.style.display === 'none' ? 'block' : 'none';
    }

    // Apply imported colors
    function applyImportedColors() {
        const input = document.getElementById('colorImportInput').value.trim();
        if (!input) {
            alert('Please paste color settings JSON first');
            return;
        }

        try {
            const settings = JSON.parse(input);

            if (settings.colorMap) {
                Object.keys(settings.colorMap).forEach(key => {
                    const code = parseInt(key);
                    if (!isNaN(code) && settings.colorMap[key]) {
                        COLOR_MAP[code] = settings.colorMap[key];
                    }
                });
            }

            if (settings.dynamicColorMap && typeof window.DYNAMIC_COLOR_MAP !== 'undefined') {
                Object.keys(settings.dynamicColorMap).forEach(key => {
                    const code = parseInt(key);
                    if (!isNaN(code) && settings.dynamicColorMap[key]) {
                        window.DYNAMIC_COLOR_MAP[code] = settings.dynamicColorMap[key];
                    }
                });
            }

            saveColorSettings();
            renderColorLists();
            renderAll();

            document.getElementById('colorImportArea').style.display = 'none';
            document.getElementById('colorImportInput').value = '';

            alert('Colors imported successfully!');
        } catch (e) {
            alert('Invalid JSON format. Please check your input.');
        }
    }

    // ==========================================
    // DESK ASSIGNMENT FUNCTIONS
    // ==========================================

    // Default desk-to-group mappings (matches pattern_loader.js BASE_DESK_CODE_MAP)
    const DEFAULT_DESK_ASSIGNMENTS = {
        // SSOM desks - Group 1
        'E05A': 1, 'A06M': 1, 'A09Z': 1, 'P12B': 1,
        // SOM desks - Group 2
        'A06C': 2, 'A09D': 2, 'P12E': 2,
        // SOM desks - Group 3
        'A06F': 3, 'P12H': 3, 'P12G': 3,
        // SOM desks - Group 4
        'A06J': 4, 'P12K': 4,
        // SOM desks - Group 5
        'A06N': 5, 'A06Q': 5, 'A06R': 5, 'A06S': 5, 'A06U': 5,
        'A06V': 5, 'A06W': 5, 'A06X': 5, 'A06Y': 5,
        // M18 desks - Group 6
        'M18M': 6, 'M18N': 6, 'M18Q': 6, 'M18R': 6, 'M18S': 6,
        'M18U': 6, 'M18V': 6, 'M18W': 6, 'M18X': 6, 'M18Y': 6,
        // Relief - Group 7
        'XX': 7, 'XXX': 7,
        // Off - Group 8
        '--': 8,
        // A10O - Group 9
        'A10O': 9
    };

    // Current desk assignments (can be modified by admin)
    let deskAssignments = { ...DEFAULT_DESK_ASSIGNMENTS };

    // Default group labels for the dropdown
    const DEFAULT_GROUP_OPTIONS = [
        { value: 1, label: 'Group 1 - SSOM (Gold)' },
        { value: 2, label: 'Group 2 - SOM A (Cyan)' },
        { value: 3, label: 'Group 3 - SOM B (Light Blue)' },
        { value: 4, label: 'Group 4 - SOM C (Red)' },
        { value: 5, label: 'Group 5 - SOM D (Pink)' },
        { value: 6, label: 'Group 6 - M18 (Silver)' },
        { value: 7, label: 'Group 7 - Relief (Yellow)' },
        { value: 8, label: 'Group 8 - Off (Green)' },
        { value: 9, label: 'Group 9 - A10O (Magenta)' }
    ];

    // Custom groups added by admin (stored in Firebase)
    let customGroups = {};  // { groupCode: { label: 'Group X - Name', color: '#hex' } }

    // Get all group options (default + custom) with current labels
    function getGroupOptions() {
        // Start with defaults but use current labels
        const options = DEFAULT_GROUP_OPTIONS.map(opt => {
            // Check for custom label
            if (customGroupLabels[opt.value]) {
                return { value: opt.value, label: customGroupLabels[opt.value] };
            }
            // Use current DESK_GROUP_LABELS or SPECIAL_COLOR_LABELS
            if (opt.value >= 1 && opt.value <= 6 && DESK_GROUP_LABELS[opt.value]) {
                return { value: opt.value, label: `Group ${opt.value} - ${DESK_GROUP_LABELS[opt.value]}` };
            }
            if ([7, 8, 9].includes(opt.value) && SPECIAL_COLOR_LABELS[opt.value]) {
                return { value: opt.value, label: `Group ${opt.value} - ${SPECIAL_COLOR_LABELS[opt.value]}` };
            }
            return opt;
        });

        // Add custom groups
        Object.keys(customGroups).forEach(code => {
            const numCode = parseInt(code);
            if (!options.find(o => o.value === numCode)) {
                options.push({
                    value: numCode,
                    label: customGroups[code].label || `Group ${numCode}`
                });
            }
        });

        // Sort by value
        options.sort((a, b) => a.value - b.value);
        return options;
    }

    // Load desk assignments from Firebase first, then localStorage as fallback
    async function loadDeskAssignments() {
        try {
            // Try Firebase first (shared across all users)
            const deskPath = (typeof BidYearIntegration !== 'undefined')
                ? BidYearIntegration.getFirebaseDataPath('deskAssignments')
                : '/deskAssignments.json';

            const response = await fetch(`${FIREBASE_URL}${deskPath}`);
            if (response.ok) {
                const assignments = await response.json();
                if (assignments && typeof assignments === 'object') {
                    deskAssignments = { ...DEFAULT_DESK_ASSIGNMENTS, ...assignments };

                    // Apply to PatternLoader using persistent custom assignments
                    if (typeof PatternLoader !== 'undefined' && PatternLoader.setCustomAssignments) {
                        PatternLoader.setCustomAssignments(deskAssignments);
                    }
                    console.log('[ColorManager] Loaded desk assignments from Firebase');
                    // Cache to localStorage
                    localStorage.setItem('bidDeskAssignments', JSON.stringify(deskAssignments));
                    return;
                }
            }
        } catch (e) {
            console.warn('[ColorManager] Firebase desk load failed, trying localStorage:', e.message);
        }

        // Fallback to localStorage
        try {
            const saved = localStorage.getItem('bidDeskAssignments');
            if (saved) {
                const assignments = JSON.parse(saved);
                deskAssignments = { ...DEFAULT_DESK_ASSIGNMENTS, ...assignments };

                // Apply to PatternLoader using persistent custom assignments
                if (typeof PatternLoader !== 'undefined' && PatternLoader.setCustomAssignments) {
                    PatternLoader.setCustomAssignments(deskAssignments);
                }
                console.log('[ColorManager] Loaded desk assignments from localStorage');
            }
        } catch (e) {
            console.warn('[ColorManager] Could not load desk assignments:', e);
        }
    }

    // Save desk assignments to Firebase (admin only) and localStorage
    async function saveDeskAssignments() {
        // Always save to localStorage as cache
        try {
            localStorage.setItem('bidDeskAssignments', JSON.stringify(deskAssignments));

            // Apply to PatternLoader using persistent custom assignments
            if (typeof PatternLoader !== 'undefined' && PatternLoader.setCustomAssignments) {
                PatternLoader.setCustomAssignments(deskAssignments);
            }
        } catch (e) {
            console.warn('[ColorManager] localStorage save failed:', e);
        }

        // Save to Firebase if admin
        if (!isAdmin) {
            console.log('[ColorManager] Not admin, skipping Firebase desk save');
            return;
        }

        try {
            const deskPath = (typeof BidYearIntegration !== 'undefined')
                ? BidYearIntegration.getFirebaseDataPath('deskAssignments')
                : '/deskAssignments.json';

            const response = await fetch(`${FIREBASE_URL}${deskPath}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(deskAssignments)
            });

            if (response.ok) {
                console.log('[ColorManager] Saved desk assignments to Firebase');
            } else {
                throw new Error('Firebase save failed');
            }
        } catch (e) {
            console.warn('[ColorManager] Could not save desk assignments to Firebase:', e);
            alert('Desk assignments saved locally. Firebase sync failed - changes may not persist for other users.');
        }
    }

    // Show/hide tabs
    function showColorTab(tab) {
        const colorsTab = document.getElementById('colorsTabContent');
        const assignmentsTab = document.getElementById('assignmentsTabContent');
        const tabColors = document.getElementById('tabColors');
        const tabAssignments = document.getElementById('tabAssignments');

        if (tab === 'colors') {
            colorsTab.style.display = 'block';
            assignmentsTab.style.display = 'none';
            tabColors.style.background = '#4ecca3';
            tabColors.style.color = '#1a1a2e';
            tabAssignments.style.background = '#333';
            tabAssignments.style.color = '#ccc';
            renderColorLists();
        } else {
            colorsTab.style.display = 'none';
            assignmentsTab.style.display = 'block';
            tabColors.style.background = '#333';
            tabColors.style.color = '#ccc';
            tabAssignments.style.background = '#4ecca3';
            tabAssignments.style.color = '#1a1a2e';
            renderDeskAssignments();
        }
    }

    // Render desk assignments list
    function renderDeskAssignments() {
        const container = document.getElementById('deskAssignmentsList');
        if (!container) return;

        // Get all desk codes from pattern data or defaults
        let allDesks = Object.keys(deskAssignments).filter(d => d !== '--');

        // Also include any desks from current ANNUAL_BID
        if (typeof ANNUAL_BID !== 'undefined') {
            ANNUAL_BID.forEach(line => {
                (line.days || []).forEach(desk => {
                    if (desk && desk !== '--' && !allDesks.includes(desk)) {
                        allDesks.push(desk);
                    }
                });
            });
        }

        // Group desks by their current color group
        const desksByGroup = {};
        allDesks.forEach(desk => {
            const group = deskAssignments[desk] || 1;
            if (!desksByGroup[group]) desksByGroup[group] = [];
            desksByGroup[group].push(desk);
        });

        // Sort desks within each group
        Object.keys(desksByGroup).forEach(g => {
            desksByGroup[g].sort();
        });

        // Get all group options for the target dropdown
        const groupOptions = getGroupOptions();

        // Build the new layout - organized by group
        let html = `
            <div style="margin-bottom:15px; padding:10px; background:#0a0a15; border-radius:8px; border:1px solid #333;">
                <div style="font-size:12px; color:#888; margin-bottom:8px;">
                    Click a desk code to move it to a different group. Desks are organized by their current color assignment.
                </div>
            </div>
        `;

        // Sort groups by number
        const sortedGroups = Object.keys(desksByGroup).map(Number).sort((a, b) => a - b);

        sortedGroups.forEach(groupNum => {
            const desks = desksByGroup[groupNum];
            const color = COLOR_MAP[groupNum] || '#888';
            const groupLabel = groupOptions.find(o => o.value === groupNum)?.label || `Group ${groupNum}`;
            const textColor = needsLightText(groupNum) ? '#fff' : '#000';

            html += `
                <div style="margin-bottom:12px; background:#1a1a2e; border-radius:8px; overflow:hidden; border:2px solid ${color};">
                    <div style="background:${color}; color:${textColor}; padding:8px 12px; font-weight:bold; font-size:13px;">
                        ${groupLabel}
                        <span style="font-weight:normal; opacity:0.8;">(${desks.length} desk${desks.length !== 1 ? 's' : ''})</span>
                    </div>
                    <div style="padding:10px; display:flex; flex-wrap:wrap; gap:6px;">
            `;

            desks.forEach(desk => {
                html += `
                    <div class="desk-chip" data-desk="${desk}" data-group="${groupNum}"
                         onclick="showDeskMoveMenu(event, '${desk}', ${groupNum})"
                         style="padding:5px 10px; background:#0f3460; border:1px solid ${color}; border-radius:4px;
                                cursor:pointer; font-family:monospace; font-weight:bold; color:#4ecca3; font-size:12px;
                                transition: all 0.2s ease;"
                         onmouseover="this.style.background='#1a4a80'; this.style.transform='scale(1.05)';"
                         onmouseout="this.style.background='#0f3460'; this.style.transform='scale(1)';">
                        ${desk}
                    </div>
                `;
            });

            html += `
                    </div>
                </div>
            `;
        });

        // Add a section showing unassigned desks if any
        const unassignedDesks = allDesks.filter(d => !deskAssignments[d]);
        if (unassignedDesks.length > 0) {
            html += `
                <div style="margin-bottom:12px; background:#1a1a2e; border-radius:8px; overflow:hidden; border:2px dashed #666;">
                    <div style="background:#333; color:#fff; padding:8px 12px; font-weight:bold; font-size:13px;">
                        Unassigned Desks
                        <span style="font-weight:normal; opacity:0.8;">(${unassignedDesks.length})</span>
                    </div>
                    <div style="padding:10px; display:flex; flex-wrap:wrap; gap:6px;">
            `;
            unassignedDesks.forEach(desk => {
                html += `
                    <div class="desk-chip" data-desk="${desk}"
                         onclick="showDeskMoveMenu(event, '${desk}', 0)"
                         style="padding:5px 10px; background:#2a2a3e; border:1px dashed #666; border-radius:4px;
                                cursor:pointer; font-family:monospace; font-weight:bold; color:#aaa; font-size:12px;">
                        ${desk}
                    </div>
                `;
            });
            html += `</div></div>`;
        }

        container.innerHTML = html;
    }

    // Show a popup menu to move a desk to a different group
    function showDeskMoveMenu(event, desk, currentGroup) {
        event.stopPropagation();

        // Remove any existing menu
        const existingMenu = document.getElementById('deskMoveMenu');
        if (existingMenu) existingMenu.remove();

        const groupOptions = getGroupOptions();

        let menuHtml = `
            <div id="deskMoveMenu" style="position:fixed; z-index:10000; background:#1a1a2e; border:2px solid #4ecca3;
                 border-radius:8px; box-shadow:0 4px 20px rgba(0,0,0,0.5); padding:8px 0; min-width:200px;">
                <div style="padding:8px 12px; border-bottom:1px solid #333; color:#4ecca3; font-weight:bold; font-size:13px;">
                    Move "${desk}" to:
                </div>
        `;

        groupOptions.forEach(opt => {
            const isCurrentGroup = opt.value === currentGroup;
            const color = COLOR_MAP[opt.value] || '#888';
            const textColor = needsLightText(opt.value) ? '#fff' : '#000';

            menuHtml += `
                <div onclick="moveDeskToGroup('${desk}', ${opt.value})"
                     style="padding:8px 12px; cursor:${isCurrentGroup ? 'default' : 'pointer'}; display:flex; align-items:center; gap:10px;
                            background:${isCurrentGroup ? '#0f3460' : 'transparent'}; opacity:${isCurrentGroup ? '0.6' : '1'};"
                     ${!isCurrentGroup ? 'onmouseover="this.style.background=\'#0f3460\'" onmouseout="this.style.background=\'transparent\'"' : ''}>
                    <div style="width:20px; height:20px; background:${color}; border-radius:3px; border:1px solid #fff;"></div>
                    <span style="color:#eee; font-size:12px; flex:1;">${opt.label.replace(/^Group \d+ - /, '')}</span>
                    ${isCurrentGroup ? '<span style="color:#4ecca3; font-size:10px;">current</span>' : ''}
                </div>
            `;
        });

        menuHtml += '</div>';

        // Create and position menu
        const menuContainer = document.createElement('div');
        menuContainer.innerHTML = menuHtml;
        document.body.appendChild(menuContainer.firstElementChild);

        const menu = document.getElementById('deskMoveMenu');
        const rect = event.target.getBoundingClientRect();

        // Position below the clicked chip
        let top = rect.bottom + 5;
        let left = rect.left;

        // Adjust if would go off screen
        if (top + menu.offsetHeight > window.innerHeight) {
            top = rect.top - menu.offsetHeight - 5;
        }
        if (left + menu.offsetWidth > window.innerWidth) {
            left = window.innerWidth - menu.offsetWidth - 10;
        }

        menu.style.top = top + 'px';
        menu.style.left = left + 'px';

        // Close menu when clicking outside
        setTimeout(() => {
            document.addEventListener('click', closeDeskMoveMenu);
        }, 10);
    }

    function closeDeskMoveMenu() {
        const menu = document.getElementById('deskMoveMenu');
        if (menu) menu.remove();
        document.removeEventListener('click', closeDeskMoveMenu);
    }

    async function moveDeskToGroup(desk, newGroup) {
        closeDeskMoveMenu();
        await changeDeskAssignment(desk, newGroup);
    }

    // Expose functions for onclick handlers in dynamically generated HTML
    window.showDeskMoveMenu = showDeskMoveMenu;
    window.closeDeskMoveMenu = closeDeskMoveMenu;
    window.moveDeskToGroup = moveDeskToGroup;
    window.openYearTimeline = openYearTimeline;

    // My Life Calendar functions
    window.showMyLifeModal = showMyLifeModal;
    window.hideMyLifeModal = hideMyLifeModal;
    window.addMyLifeDate = addMyLifeDate;
    window.addMyLifeDateRange = addMyLifeDateRange;
    window.removeMyLifeDate = removeMyLifeDate;
    window.clearAllMyLifeDates = clearAllMyLifeDates;
    window.analyzeMyLifeLines = analyzeMyLifeLines;
    window.filterMyLifeResults = filterMyLifeResults;
    window.exportMyLifeDates = exportMyLifeDates;
    window.importMyLifeDates = importMyLifeDates;

    // Line Summary functions
    window.toggleLineSummary = toggleLineSummary;
    window.populateLineSummary = populateLineSummary;

    // Holiday filter functions
    window.toggleHolidayFilter = toggleHolidayFilter;
    window.clearHolidayFilters = clearHolidayFilters;

    // Header dropdown functions
    window.toggleHeaderDropdown = toggleHeaderDropdown;
    window.closeHeaderDropdowns = closeHeaderDropdowns;

    // Your Edit standalone functions
    window.openYourEditStandalone = openYourEditStandalone;
    window.hideYourEditPicker = hideYourEditPicker;
    window.launchYourEdit = launchYourEdit;
    window.selectAndLaunchYourEdit = selectAndLaunchYourEdit;
    window.openSavedPlanFromPicker = openSavedPlanFromPicker;
    window.openAutoSwapFromCompare = openAutoSwapFromCompare;
    window.filterLineCards = filterLineCards;

    // Change a desk's group assignment
    async function changeDeskAssignment(desk, newGroup) {
        deskAssignments[desk] = newGroup;
        await saveDeskAssignments();
        renderDeskAssignments();

        // Re-transform patterns if PatternLoader is available
        if (typeof PatternLoader !== 'undefined' && typeof window.PATTERN_METADATA !== 'undefined') {
            // Reload patterns to apply new assignments
            await reloadPatternsWithNewAssignments();
        }

        renderAll();
    }

    // Reload patterns with updated desk assignments
    async function reloadPatternsWithNewAssignments() {
        try {
            // If we have raw pattern data, re-transform it
            if (typeof PatternLoader !== 'undefined') {
                // Set custom assignments that persist across transforms
                if (PatternLoader.setCustomAssignments) {
                    PatternLoader.setCustomAssignments(deskAssignments);
                }

                // Re-load patterns to apply changes
                await PatternLoader.load('patterns.json');
                ANNUAL_BID = window.ANNUAL_BID;
                console.log('[ColorManager] Reloaded patterns with new assignments');

                // CRITICAL: Regenerate calendar to apply seasonal desk transformations
                if (typeof initializeCalendar === 'function') {
                    initializeCalendar();
                    console.log('[ColorManager] Calendar regenerated');
                }
            }
        } catch (e) {
            console.warn('[ColorManager] Could not reload patterns:', e);
        }
    }

    // Update reset function to also reset desk assignments
    const originalResetColorsToDefault = resetColorsToDefault;
    resetColorsToDefault = async function() {
        if (!confirm('Reset all colors AND desk assignments to defaults? This cannot be undone.')) return;

        // Reset colors
        Object.keys(DEFAULT_COLOR_MAP).forEach(key => {
            COLOR_MAP[parseInt(key)] = DEFAULT_COLOR_MAP[parseInt(key)];
        });

        // Reset desk assignments
        deskAssignments = { ...DEFAULT_DESK_ASSIGNMENTS };

        await saveColorSettings();
        await saveDeskAssignments();
        renderColorLists();
        renderDeskAssignments();

        // Reload patterns
        await reloadPatternsWithNewAssignments();
        renderAll();

        alert('Colors and desk assignments reset to defaults!');
    };

    // Update export to include desk assignments
    const originalExportColorSettings = exportColorSettings;
    exportColorSettings = function() {
        const settings = {
            colorMap: { ...COLOR_MAP },
            deskAssignments: { ...deskAssignments },
            dynamicColorMap: typeof window.DYNAMIC_COLOR_MAP !== 'undefined' ? { ...window.DYNAMIC_COLOR_MAP } : {},
            exportedAt: new Date().toISOString()
        };

        const json = JSON.stringify(settings, null, 2);
        navigator.clipboard.writeText(json).then(() => {
            alert('Color settings and desk assignments copied to clipboard!');
        }).catch(() => {
            prompt('Copy these settings:', json);
        });
    };

    // Update import to include desk assignments
    const originalApplyImportedColors = applyImportedColors;
    applyImportedColors = async function() {
        const input = document.getElementById('colorImportInput').value.trim();
        if (!input) {
            alert('Please paste settings JSON first');
            return;
        }

        try {
            const settings = JSON.parse(input);

            if (settings.colorMap) {
                Object.keys(settings.colorMap).forEach(key => {
                    const code = parseInt(key);
                    if (!isNaN(code) && settings.colorMap[key]) {
                        COLOR_MAP[code] = settings.colorMap[key];
                    }
                });
            }

            if (settings.deskAssignments) {
                Object.keys(settings.deskAssignments).forEach(desk => {
                    deskAssignments[desk] = settings.deskAssignments[desk];
                });
            }

            if (settings.dynamicColorMap && typeof window.DYNAMIC_COLOR_MAP !== 'undefined') {
                Object.keys(settings.dynamicColorMap).forEach(key => {
                    const code = parseInt(key);
                    if (!isNaN(code) && settings.dynamicColorMap[key]) {
                        window.DYNAMIC_COLOR_MAP[code] = settings.dynamicColorMap[key];
                    }
                });
            }

            await saveColorSettings();
            await saveDeskAssignments();
            renderColorLists();
            renderDeskAssignments();
            await reloadPatternsWithNewAssignments();
            renderAll();

            document.getElementById('colorImportArea').style.display = 'none';
            document.getElementById('colorImportInput').value = '';

            alert('Colors and desk assignments imported successfully!');
        } catch (e) {
            alert('Invalid JSON format. Please check your input.');
        }
    };

    // Note: Color settings, custom groups, group labels, and desk assignments
    // are now loaded in DOMContentLoaded handler to ensure proper initialization order
