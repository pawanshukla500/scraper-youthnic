using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using System.Web.Script.Serialization;

namespace FlipkartScraperDesktop
{
    public class MainForm : Form
    {
        private const string AppTitle = "Flipkart Scraper Worker — Desktop Node";
        private const int DefaultPort = 48291;

        // Cohesive control-room obsidian + signal teal workbench palette
        private static readonly Color BgBase = Color.FromArgb(8, 12, 17);           // #080C11
        private static readonly Color BgSurface = Color.FromArgb(13, 18, 25);       // #0D1219
        private static readonly Color BgCard = Color.FromArgb(18, 25, 35);          // #121923
        private static readonly Color BgInput = Color.FromArgb(10, 15, 22);         // #0A0F16
        private static readonly Color BorderSubtle = Color.FromArgb(30, 41, 57);    // #1E2939
        private static readonly Color BorderStrong = Color.FromArgb(46, 63, 87);    // #2E3F57
        private static readonly Color AccentTeal = Color.FromArgb(20, 184, 166);    // #14B8A6
        private static readonly Color AccentTealBtn = Color.FromArgb(15, 118, 110); // #0F766E
        private static readonly Color BtnNeutral = Color.FromArgb(26, 35, 49);    // #1A2331
        private static readonly Color BtnHover = Color.FromArgb(36, 49, 68);      // #243144
        private static readonly Color BtnDanger = Color.FromArgb(153, 27, 27);    // #991B1B
        private static readonly Color TextPrimary = Color.FromArgb(241, 245, 249);
        private static readonly Color TextSecondary = Color.FromArgb(169, 183, 201);
        private static readonly Color TextMuted = Color.FromArgb(128, 145, 168);
        private static readonly Color StatusOk = Color.FromArgb(52, 211, 153);
        private static readonly Color StatusWarn = Color.FromArgb(251, 191, 36);
        private static readonly Color StatusErr = Color.FromArgb(248, 113, 113);

        private int _port = DefaultPort;
        private string _appUrl = "http://127.0.0.1:48291";
        private string _serverUrl = "https://scraper.youthnic.shop";
        private string _appVersion = "";
        private bool _isSignedIn = false;
        private string _authToken = "";
        private string _userEmail = "";
        private bool _uiConfigSynced = false;
        private string _lastSyncedSchedKey = "";
        private int _refreshInFlight = 0;
        private string _lastLoggedDbErr = "";
        private ToolTip _toolTip = new ToolTip();

        // Active OTP prompt context
        private string _otpKind = "";
        private string _otpTarget = "";

        // Background Engine Process
        private Process _engineProcess = null;
        private System.Windows.Forms.Timer _pollTimer = null;

        // System Tray
        private NotifyIcon _trayIcon = null;
        private ContextMenuStrip _trayMenu = null;

        // UI Components
        private Panel _headerPanel;
        private Label _lblTitle;
        private Label _lblDbStatus;
        private Label _lblEngineStatus;
        private Label _lblUser;
        private Button _btnSignOut;

        // Custom dark navigation strip & borderless page deck (replaces bright Windows TabControl chrome)
        private Panel _navPanel;
        private Panel _contentHost;
        private Panel _activePage;
        private readonly Dictionary<Button, Panel> _navMap = new Dictionary<Button, Panel>();
        private Panel _tabDashboard;
        private Panel _tabQueue;
        private Panel _tabWorkers;
        private Panel _tabScheduler;
        private Panel _tabSeller;
        private Panel _tabSettings;

        // KPI Cards
        private Label _valDbHealth;
        private Label _valCatalog;
        private Label _valOffers;
        private Label _valPricesToday;
        private Label _valRecalls;
        private Label _valStaging;

        // Dashboard Controls
        private Button _btnStartPrice;
        private Button _btnStartOffer;
        private Button _btnStartRecall;
        private Button _btnStartActiveListingsDash;
        private Button _btnRunPipeline;
        private Button _btnStopScraper;
        private Button _btnSellerLogin;
        private Button _btnRefreshStats;
        private Button _btnOpenWeb;

        // Inline OTP Alert Banner
        private Panel _pnlOtpBanner;
        private Label _lblOtpBanner;
        private TextBox _txtOtpCode;
        private Button _btnSubmitOtp;

        // Queue Tab Controls
        private Label _lblQueueSummary;
        private Button _btnQueuePoll;
        private Button _btnQueueRefresh;
        private Button _btnQueueCancel;
        private Button _btnQueueOtp;
        private ListView _lvQueue;

        // Marketplace Workers Tab Controls
        private Button _btnWOffers;
        private Button _btnWPrices;
        private Button _btnWRecalls;
        private Button _btnWActiveListings;
        private Button _btnWPipeline;
        private Button _btnWStopAll;
        private TextBox _txtAmazonAsins;
        private ComboBox _cmbAmazonMode;
        private NumericUpDown _numAmazonWorkers;
        private Button _btnStartAmazon;
        private TextBox _txtMyntraUrl;
        private NumericUpDown _numMyntraPages;
        private Button _btnStartMyntra;
        private ComboBox _cmbReviewsMp;
        private TextBox _txtReviewsIds;
        private NumericUpDown _numReviewsDays;
        private Button _btnStartReviews;

        // Progress
        private ProgressBar _progressBar;
        private Label _lblProgress;

        // Console
        private RichTextBox _rtbLog;
        private CheckBox _chkAutoScroll;
        private Button _btnClearLog;

        // Scheduler Tab Controls
        private TextBox _txtOfferTime;
        private TextBox _txtPriceTime;
        private CheckBox _chkSchedulerEnabled;
        private Label _lblNextSchedule;
        private Button _btnSaveSchedule;

        // Seller Tab Controls
        private Label _lblSellerStatus;
        private Label _lblSellerLastLogin;
        private Label _lblSellerCredStatus;
        private TextBox _txtSellerEmail;
        private TextBox _txtSellerPassword;
        private Button _btnSaveSellerCreds;
        private Button _btnAutoSellerLogin;
        private Button _btnLaunchSellerHub;
        private Button _btnValidateSeller;
        private Button _btnSyncSellerCookies;
        private bool _sellerFieldsSynced = false;

        // Single-instance bring-to-front signal
        private EventWaitHandle _showEvent = null;
        private volatile bool _shuttingDown = false;

        // Settings Tab Controls
        private TextBox _txtServerUrl;
        private TextBox _txtDbUrl;
        private NumericUpDown _numWorkers;
        private NumericUpDown _numBatchSize;
        private TextBox _txtStagingPath;
        private TextBox _txtDownloadsPath;
        private Button _btnSaveSettings;
        private Button _btnTestDb;
        private Button _btnOpenStagingDir;
        private Button _btnOpenDownloadsDir;
        private Button _btnCheckUpdates;
        private Label _lblUpdateStatus;

        private class HttpStatusException : Exception
        {
            public int StatusCode;
            public string ResponseBody;
            public HttpStatusException(int statusCode, string responseBody, string message) : base(message)
            {
                StatusCode = statusCode;
                ResponseBody = responseBody;
            }
        }

        private static int ResolvePort()
        {
            string raw = Environment.GetEnvironmentVariable("DESKTOP_PORT");
            int parsed = DefaultPort;
            if (!string.IsNullOrEmpty(raw) && int.TryParse(raw.Trim(), out parsed) && parsed >= 1 && parsed <= 65535)
            {
                return parsed;
            }
            return DefaultPort;
        }

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        private static string ResolveShowEventName(int port)
        {
            return "Local\\FlipkartScraperWorkerShowEvent_" + port;
        }

        private static string ResolveAppDataDir()
        {
            return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "data");
        }

        [STAThread]
        public static void Main()
        {
            try { SetProcessDPIAware(); } catch { }

            int port = ResolvePort();
            string mutexName = port == DefaultPort
                ? "Global\\FlipkartScraperWorkerAppMutex_v1"
                : "Global\\FlipkartScraperWorkerAppMutex_" + port;

            bool createdNew;
            using (Mutex mutex = new Mutex(true, mutexName, out createdNew))
            {
                if (!createdNew)
                {
                    // Bring the already-running instance window cleanly to the front instead of blocking with a popup.
                    bool signaled = false;
                    string showEventName = ResolveShowEventName(port);
                    for (int attempt = 0; attempt < 4 && !signaled; attempt++)
                    {
                        try
                        {
                            using (EventWaitHandle ev = EventWaitHandle.OpenExisting(showEventName))
                            {
                                ev.Set();
                                signaled = true;
                            }
                        }
                        catch
                        {
                            Thread.Sleep(150);
                        }
                    }
                    if (!signaled)
                    {
                        try
                        {
                            Process current = Process.GetCurrentProcess();
                            Process[] procs = Process.GetProcessesByName(current.ProcessName);
                            foreach (Process p in procs)
                            {
                                if (p.Id != current.Id && p.MainWindowHandle != IntPtr.Zero)
                                {
                                    SetForegroundWindow(p.MainWindowHandle);
                                    signaled = true;
                                    break;
                                }
                            }
                        }
                        catch { }
                    }
                    if (!signaled)
                    {
                        MessageBox.Show(
                            "Flipkart Scraper Worker is already running in your Windows System Tray.",
                            "Flipkart Scraper Worker",
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Information
                        );
                    }
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MainForm());
            }
        }

        public MainForm()
        {
            _port = ResolvePort();
            _appUrl = "http://127.0.0.1:" + _port;

            InitializeComponent();
            SetupSystemTray();
            StartShowWindowListener();

            // Load saved token hint if present (reconciled live with /api/agent/status & /api/auth/me)
            LoadLocalToken();

            // Start background engine and connect
            StartBackgroundEngine();

            // Start status polling timer (cronManager inside engine handles background scheduling)
            _pollTimer = new System.Windows.Forms.Timer();
            _pollTimer.Interval = 4000;
            _pollTimer.Tick += new EventHandler(OnPollTick);
            _pollTimer.Start();

            // Immediate initial status fetch once engine comes up
            System.Windows.Forms.Timer bootRefresh = new System.Windows.Forms.Timer();
            bootRefresh.Interval = 1500;
            bootRefresh.Tick += new EventHandler(delegate(object s, EventArgs e) {
                bootRefresh.Stop();
                bootRefresh.Dispose();
                RefreshStatus();
            });
            bootRefresh.Start();

            // Background update check timer (initial check after 6s, then every 2 hours)
            System.Windows.Forms.Timer updateTimer = new System.Windows.Forms.Timer();
            updateTimer.Interval = 6000;
            updateTimer.Tick += new EventHandler(delegate(object s, EventArgs e) {
                updateTimer.Interval = 2 * 60 * 60 * 1000;
                CheckForUpdatesAsync(false);
            });
            updateTimer.Start();
        }

        private void InitializeComponent()
        {
            this.Text = AppTitle;
            this.Size = new Size(1160, 800);
            this.MinimumSize = new Size(950, 650);
            this.StartPosition = FormStartPosition.CenterScreen;
            this.BackColor = BgBase;
            this.ForeColor = TextPrimary;
            this.Font = new Font("Segoe UI", 9F, FontStyle.Regular, GraphicsUnit.Point);

            // 1. Header Panel (responsive left brand + flow status rail + right auth)
            _headerPanel = new Panel();
            _headerPanel.Size = new Size(1160, 62);
            _headerPanel.Dock = DockStyle.Top;
            _headerPanel.BackColor = BgSurface;
            _headerPanel.Padding = new Padding(16, 10, 16, 10);
            _headerPanel.Paint += new PaintEventHandler(delegate(object s, PaintEventArgs pe)
            {
                using (Pen borderPen = new Pen(BorderSubtle, 1))
                {
                    pe.Graphics.DrawLine(borderPen, 0, _headerPanel.Height - 1, _headerPanel.Width, _headerPanel.Height - 1);
                }
                using (SolidBrush logoBg = new SolidBrush(Color.FromArgb(14, 52, 54)))
                using (Pen logoBorder = new Pen(Color.FromArgb(20, 184, 166), 1))
                {
                    Rectangle r = new Rectangle(16, 16, 30, 30);
                    pe.Graphics.FillRectangle(logoBg, r);
                    pe.Graphics.DrawRectangle(logoBorder, r);
                }
                using (SolidBrush bolt = new SolidBrush(AccentTeal))
                {
                    Point[] pts = new Point[] {
                        new Point(33, 21), new Point(25, 32), new Point(31, 32),
                        new Point(29, 41), new Point(37, 30), new Point(31, 30)
                    };
                    pe.Graphics.FillPolygon(bolt, pts);
                }
            });

            _lblTitle = new Label();
            _lblTitle.Text = "Flipkart Scraper Worker";
            _lblTitle.Font = new Font("Segoe UI", 10.5F, FontStyle.Bold);
            _lblTitle.ForeColor = TextPrimary;
            _lblTitle.AutoSize = true;
            _lblTitle.Location = new Point(56, 13);

            Label lblBrandSub = new Label();
            lblBrandSub.Text = "Desktop Automation Node";
            lblBrandSub.Font = new Font("Segoe UI", 8F, FontStyle.Regular);
            lblBrandSub.ForeColor = TextMuted;
            lblBrandSub.AutoSize = true;
            lblBrandSub.Location = new Point(56, 33);

            FlowLayoutPanel pnlHeaderStatuses = new FlowLayoutPanel();
            pnlHeaderStatuses.Location = new Point(250, 18);
            pnlHeaderStatuses.Size = new Size(560, 26);
            pnlHeaderStatuses.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            pnlHeaderStatuses.WrapContents = false;
            pnlHeaderStatuses.AutoScroll = false;
            pnlHeaderStatuses.FlowDirection = FlowDirection.LeftToRight;

            _lblEngineStatus = new Label();
            _lblEngineStatus.Text = "● Engine: Initializing";
            _lblEngineStatus.Font = new Font("Segoe UI", 8.75F, FontStyle.Bold);
            _lblEngineStatus.ForeColor = StatusWarn;
            _lblEngineStatus.AutoSize = true;
            _lblEngineStatus.Margin = new Padding(0, 4, 18, 0);

            _lblDbStatus = new Label();
            _lblDbStatus.Text = "● DB: Connecting...";
            _lblDbStatus.Font = new Font("Segoe UI", 8.75F, FontStyle.Bold);
            _lblDbStatus.ForeColor = StatusWarn;
            _lblDbStatus.AutoSize = true;
            _lblDbStatus.Margin = new Padding(0, 4, 8, 0);

            pnlHeaderStatuses.Controls.Add(_lblEngineStatus);
            pnlHeaderStatuses.Controls.Add(_lblDbStatus);

            _lblUser = new Label();
            _lblUser.Text = "Not Signed In";
            _lblUser.Font = new Font("Segoe UI", 8.75F, FontStyle.Regular);
            _lblUser.ForeColor = TextSecondary;
            _lblUser.AutoSize = false;
            _lblUser.Size = new Size(210, 22);
            _lblUser.TextAlign = ContentAlignment.MiddleRight;
            _lblUser.AutoEllipsis = true;
            _lblUser.Location = new Point(_headerPanel.Width - 322, 20);
            _lblUser.Anchor = AnchorStyles.Top | AnchorStyles.Right;

            _btnSignOut = CreateButton("Sign In", BtnNeutral, 88);
            _btnSignOut.Height = 30;
            _btnSignOut.Location = new Point(_headerPanel.Width - 104, 16);
            _btnSignOut.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _btnSignOut.Click += new EventHandler(BtnSignOut_Click);

            _headerPanel.Controls.Add(_lblTitle);
            _headerPanel.Controls.Add(lblBrandSub);
            _headerPanel.Controls.Add(pnlHeaderStatuses);
            _headerPanel.Controls.Add(_lblUser);
            _headerPanel.Controls.Add(_btnSignOut);

            // 2. Dark Navigation Bar + Borderless Content Host (no Windows classic white tab chrome)
            _navPanel = new Panel();
            _navPanel.Dock = DockStyle.Top;
            _navPanel.Height = 42;
            _navPanel.BackColor = BgSurface;
            _navPanel.Padding = new Padding(14, 0, 14, 0);
            _navPanel.Paint += new PaintEventHandler(delegate(object s, PaintEventArgs pe)
            {
                using (Pen borderPen = new Pen(BorderSubtle, 1))
                {
                    pe.Graphics.DrawLine(borderPen, 0, _navPanel.Height - 1, _navPanel.Width, _navPanel.Height - 1);
                }
            });

            FlowLayoutPanel navFlow = new FlowLayoutPanel();
            navFlow.Dock = DockStyle.Fill;
            navFlow.FlowDirection = FlowDirection.LeftToRight;
            navFlow.WrapContents = false;
            navFlow.BackColor = Color.Transparent;

            _contentHost = new Panel();
            _contentHost.Dock = DockStyle.Fill;
            _contentHost.BackColor = BgBase;

            _tabDashboard = new Panel() { Dock = DockStyle.Fill, BackColor = BgBase, Visible = false };
            _tabQueue = new Panel() { Dock = DockStyle.Fill, BackColor = BgBase, Visible = false };
            _tabWorkers = new Panel() { Dock = DockStyle.Fill, BackColor = BgBase, Visible = false };
            _tabScheduler = new Panel() { Dock = DockStyle.Fill, BackColor = BgBase, Visible = false };
            _tabSeller = new Panel() { Dock = DockStyle.Fill, BackColor = BgBase, Visible = false };
            _tabSettings = new Panel() { Dock = DockStyle.Fill, BackColor = BgBase, Visible = false };

            _contentHost.Controls.AddRange(new Control[] {
                _tabDashboard, _tabQueue, _tabWorkers, _tabScheduler, _tabSeller, _tabSettings
            });

            Button navDash = CreateNavButton("Live Dashboard", _tabDashboard, navFlow);
            CreateNavButton("Server Queue & Jobs", _tabQueue, navFlow);
            CreateNavButton("Marketplace Workers", _tabWorkers, navFlow);
            CreateNavButton("Auto Scheduler", _tabScheduler, navFlow);
            CreateNavButton("Seller Session", _tabSeller, navFlow);
            CreateNavButton("Database & Settings", _tabSettings, navFlow);
            _navPanel.Controls.Add(navFlow);

            // Build Page Contents
            BuildDashboardTab();
            BuildQueueTab();
            BuildWorkersTab();
            BuildSchedulerTab();
            BuildSellerTab();
            BuildSettingsTab();

            SelectPage(_tabDashboard);
            if (navDash != null) navDash.Invalidate();

            this.Controls.Add(_contentHost);
            this.Controls.Add(_navPanel);
            this.Controls.Add(_headerPanel);
            this.FormClosing += new FormClosingEventHandler(MainForm_FormClosing);
            this.Resize += new EventHandler(MainForm_Resize);
        }

        private Button CreateNavButton(string label, Panel page, FlowLayoutPanel parent)
        {
            Button btn = new Button();
            btn.Text = label;
            btn.AutoSize = true;
            btn.MinimumSize = new Size(105, 41);
            btn.MaximumSize = new Size(210, 41);
            btn.Margin = new Padding(0, 0, 4, 0);
            btn.Padding = new Padding(10, 0, 10, 0);
            btn.FlatStyle = FlatStyle.Flat;
            btn.FlatAppearance.BorderSize = 0;
            btn.FlatAppearance.MouseOverBackColor = BgCard;
            btn.FlatAppearance.MouseDownBackColor = BtnNeutral;
            btn.BackColor = Color.Transparent;
            btn.ForeColor = TextSecondary;
            btn.Font = new Font("Segoe UI", 9.25F, FontStyle.Regular);
            btn.Cursor = Cursors.Hand;
            btn.Paint += new PaintEventHandler(delegate(object s, PaintEventArgs pe)
            {
                Panel mapped;
                if (_navMap.TryGetValue(btn, out mapped) && mapped == _activePage)
                {
                    using (SolidBrush bar = new SolidBrush(AccentTeal))
                    {
                        pe.Graphics.FillRectangle(bar, 6, btn.Height - 3, btn.Width - 12, 3);
                    }
                }
            });
            btn.Click += new EventHandler(delegate(object s, EventArgs e)
            {
                SelectPage(page);
            });
            _navMap[btn] = page;
            parent.Controls.Add(btn);
            return btn;
        }

        private void SelectPage(Panel targetPage)
        {
            _activePage = targetPage;
            foreach (Panel p in new Panel[] { _tabDashboard, _tabQueue, _tabWorkers, _tabScheduler, _tabSeller, _tabSettings })
            {
                if (p != null) p.Visible = (p == targetPage);
            }
            foreach (KeyValuePair<Button, Panel> kv in _navMap)
            {
                bool active = (kv.Value == targetPage);
                kv.Key.ForeColor = active ? TextPrimary : TextSecondary;
                kv.Key.BackColor = active ? BgCard : Color.Transparent;
                kv.Key.Font = new Font("Segoe UI", 9.25F, active ? FontStyle.Bold : FontStyle.Regular);
                kv.Key.Invalidate();
            }
        }

        private void BuildDashboardTab()
        {
            TableLayoutPanel pnlCards = new TableLayoutPanel();
            pnlCards.Dock = DockStyle.Top;
            pnlCards.Height = 92;
            pnlCards.ColumnCount = 6;
            pnlCards.RowCount = 1;
            pnlCards.Padding = new Padding(14, 12, 14, 8);
            pnlCards.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
            for (int ci = 0; ci < 6; ci++)
            {
                pnlCards.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 16.6667F));
            }

            Panel c1 = CreateCard("PostgreSQL DB", "Online", StatusOk, out _valDbHealth);
            Panel c2 = CreateCard("Catalog Items", "...", AccentTeal, out _valCatalog);
            Panel c3 = CreateCard("Active Offers", "...", TextPrimary, out _valOffers);
            Panel c4 = CreateCard("Prices Today", "...", AccentTeal, out _valPricesToday);
            Panel c5 = CreateCard("FBF Recalls", "...", TextPrimary, out _valRecalls);
            Panel c6 = CreateCard("Staging & Downloads", "Clean (0)", StatusOk, out _valStaging);

            Panel[] cardList = new Panel[] { c1, c2, c3, c4, c5, c6 };
            for (int idx = 0; idx < cardList.Length; idx++)
            {
                cardList[idx].Dock = DockStyle.Fill;
                cardList[idx].Margin = new Padding(idx == 0 ? 0 : 4, 0, idx == 5 ? 0 : 4, 0);
                pnlCards.Controls.Add(cardList[idx], idx, 0);
            }

            // Flow-wrapped Action Strip (zero horizontal clipping at MinimumSize 950px)
            FlowLayoutPanel pnlActions = new FlowLayoutPanel();
            pnlActions.Dock = DockStyle.Top;
            pnlActions.AutoSize = true;
            pnlActions.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            pnlActions.WrapContents = true;
            pnlActions.FlowDirection = FlowDirection.LeftToRight;
            pnlActions.Padding = new Padding(14, 4, 14, 8);

            _btnRunPipeline = CreateButton("Full Pipeline", AccentTealBtn, 118);
            _btnRunPipeline.Margin = new Padding(0, 2, 8, 4);
            _btnRunPipeline.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("pipeline/start"); });

            _btnStartPrice = CreateButton("Price Scrape", BtnNeutral, 108);
            _btnStartPrice.Margin = new Padding(0, 2, 8, 4);
            _btnStartPrice.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("prices/start"); });

            _btnStartOffer = CreateButton("Offer Scrape", BtnNeutral, 108);
            _btnStartOffer.Margin = new Padding(0, 2, 8, 4);
            _btnStartOffer.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("offers/start"); });

            _btnStartActiveListingsDash = CreateButton("Active Listings", BtnNeutral, 118);
            _btnStartActiveListingsDash.Margin = new Padding(0, 2, 8, 4);
            _btnStartActiveListingsDash.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("active-listings/start"); });

            _btnStartRecall = CreateButton("FBF Recall", BtnNeutral, 100);
            _btnStartRecall.Margin = new Padding(0, 2, 8, 4);
            _btnStartRecall.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("recalls/start"); });

            _btnStopScraper = CreateButton("Stop All", BtnDanger, 88);
            _btnStopScraper.Margin = new Padding(0, 2, 8, 4);
            _btnStopScraper.Click += new EventHandler(delegate(object s, EventArgs e) { StopActiveWorkers(); });

            _btnSellerLogin = CreateButton("Seller Login", BtnNeutral, 104);
            _btnSellerLogin.Margin = new Padding(0, 2, 8, 4);
            _btnSellerLogin.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("login/open"); });

            _btnRefreshStats = CreateButton("Refresh", BtnNeutral, 84);
            _btnRefreshStats.Margin = new Padding(0, 2, 8, 4);
            _btnRefreshStats.Click += new EventHandler(delegate(object s, EventArgs e) { RefreshStatus(); });

            _btnOpenWeb = CreateButton("Web Console", BtnNeutral, 112);
            _btnOpenWeb.Margin = new Padding(0, 2, 0, 4);
            _btnOpenWeb.Click += new EventHandler(delegate(object s, EventArgs e) { Process.Start(_appUrl); });

            pnlActions.Controls.AddRange(new Control[] {
                _btnRunPipeline, _btnStartPrice, _btnStartOffer, _btnStartActiveListingsDash, _btnStartRecall, _btnStopScraper, _btnSellerLogin, _btnRefreshStats, _btnOpenWeb
            });

            // Inline OTP Alert Banner (shown whenever a queue job or login waits for an OTP)
            _pnlOtpBanner = new Panel();
            _pnlOtpBanner.Size = new Size(1120, 46);
            _pnlOtpBanner.Dock = DockStyle.Top;
            _pnlOtpBanner.Visible = false;
            _pnlOtpBanner.BackColor = Color.FromArgb(46, 32, 12);
            _pnlOtpBanner.Padding = new Padding(14, 7, 14, 7);
            _pnlOtpBanner.Paint += new PaintEventHandler(delegate(object s, PaintEventArgs pe)
            {
                using (Pen pen = new Pen(Color.FromArgb(180, 120, 20), 1))
                {
                    pe.Graphics.DrawLine(pen, 0, _pnlOtpBanner.Height - 1, _pnlOtpBanner.Width, _pnlOtpBanner.Height - 1);
                }
            });

            _lblOtpBanner = new Label();
            _lblOtpBanner.Text = "OTP Verification Waiting: Enter code";
            _lblOtpBanner.Font = new Font("Segoe UI", 9.25F, FontStyle.Bold);
            _lblOtpBanner.ForeColor = StatusWarn;
            _lblOtpBanner.AutoSize = false;
            _lblOtpBanner.Location = new Point(14, 12);
            _lblOtpBanner.Size = new Size(760, 22);
            _lblOtpBanner.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            _txtOtpCode = new TextBox();
            _txtOtpCode.Size = new Size(116, 26);
            _txtOtpCode.Location = new Point(_pnlOtpBanner.Width - 242, 10);
            _txtOtpCode.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _txtOtpCode.BackColor = BgInput;
            _txtOtpCode.ForeColor = TextPrimary;
            _txtOtpCode.Font = new Font("Consolas", 10.5F, FontStyle.Bold);
            _txtOtpCode.BorderStyle = BorderStyle.FixedSingle;
            _txtOtpCode.MaxLength = 10;

            _btnSubmitOtp = CreateButton("Submit OTP", AccentTealBtn, 110);
            _btnSubmitOtp.Height = 28;
            _btnSubmitOtp.Location = new Point(_pnlOtpBanner.Width - 118, 9);
            _btnSubmitOtp.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _btnSubmitOtp.Click += new EventHandler(BtnSubmitOtp_Click);

            _pnlOtpBanner.Controls.Add(_lblOtpBanner);
            _pnlOtpBanner.Controls.Add(_txtOtpCode);
            _pnlOtpBanner.Controls.Add(_btnSubmitOtp);

            // Progress Section
            Panel pnlProgress = new Panel();
            pnlProgress.Dock = DockStyle.Top;
            pnlProgress.Height = 42;
            pnlProgress.Padding = new Padding(12, 4, 12, 4);

            _progressBar = new ProgressBar();
            _progressBar.Dock = DockStyle.Top;
            _progressBar.Height = 10;
            _progressBar.Value = 0;

            _lblProgress = new Label();
            _lblProgress.Text = "Worker Ready. Waiting for server queue requests or manual triggers.";
            _lblProgress.Font = new Font("Segoe UI", 9F, FontStyle.Regular);
            _lblProgress.ForeColor = TextSecondary;
            _lblProgress.Dock = DockStyle.Bottom;
            _lblProgress.Height = 22;

            pnlProgress.Controls.Add(_lblProgress);
            pnlProgress.Controls.Add(_progressBar);

            // Log Console Section
            Panel pnlConsole = new Panel();
            pnlConsole.Dock = DockStyle.Fill;
            pnlConsole.Padding = new Padding(12, 4, 12, 10);

            Panel pnlConsoleHeader = new Panel();
            pnlConsoleHeader.Size = new Size(1100, 32);
            pnlConsoleHeader.Dock = DockStyle.Top;

            Label lblLogTitle = new Label();
            lblLogTitle.Text = "REAL-TIME WORKER & QUEUE LOGS";
            lblLogTitle.Font = new Font("Segoe UI", 8.75F, FontStyle.Bold);
            lblLogTitle.ForeColor = TextSecondary;
            lblLogTitle.AutoSize = true;
            lblLogTitle.Location = new Point(0, 7);

            _chkAutoScroll = new CheckBox();
            _chkAutoScroll.Text = "Auto-scroll";
            _chkAutoScroll.Checked = true;
            _chkAutoScroll.ForeColor = TextSecondary;
            _chkAutoScroll.AutoSize = true;
            _chkAutoScroll.Location = new Point(pnlConsoleHeader.Width - 205, 5);
            _chkAutoScroll.Anchor = AnchorStyles.Top | AnchorStyles.Right;

            _btnClearLog = new Button();
            _btnClearLog.Text = "Clear Logs";
            _btnClearLog.Size = new Size(92, 24);
            _btnClearLog.Location = new Point(pnlConsoleHeader.Width - 96, 3);
            _btnClearLog.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _btnClearLog.FlatStyle = FlatStyle.Flat;
            _btnClearLog.BackColor = BtnNeutral;
            _btnClearLog.ForeColor = TextPrimary;
            _btnClearLog.FlatAppearance.BorderColor = BorderSubtle;
            _btnClearLog.FlatAppearance.BorderSize = 1;
            _btnClearLog.Cursor = Cursors.Hand;
            _btnClearLog.Click += new EventHandler(delegate(object s, EventArgs e) { _rtbLog.Clear(); });

            pnlConsoleHeader.Controls.Add(lblLogTitle);
            pnlConsoleHeader.Controls.Add(_chkAutoScroll);
            pnlConsoleHeader.Controls.Add(_btnClearLog);

            _rtbLog = new RichTextBox();
            _rtbLog.Dock = DockStyle.Fill;
            _rtbLog.BackColor = Color.FromArgb(8, 11, 16);
            _rtbLog.ForeColor = TextPrimary;
            _rtbLog.Font = new Font("Consolas", 9.25F, FontStyle.Regular);
            _rtbLog.BorderStyle = BorderStyle.FixedSingle;
            _rtbLog.ReadOnly = true;

            pnlConsole.Controls.Add(_rtbLog);
            pnlConsole.Controls.Add(pnlConsoleHeader);

            _tabDashboard.Controls.Add(pnlConsole);
            _tabDashboard.Controls.Add(pnlProgress);
            _tabDashboard.Controls.Add(_pnlOtpBanner);
            _tabDashboard.Controls.Add(pnlActions);
            _tabDashboard.Controls.Add(pnlCards);
        }

        private void BuildQueueTab()
        {
            Panel pnlTop = new Panel();
            pnlTop.Size = new Size(1120, 82);
            pnlTop.Dock = DockStyle.Top;
            pnlTop.Padding = new Padding(16, 12, 16, 8);
            pnlTop.BackColor = BgBase;

            Label title = new Label();
            title.Text = "Server Request Queue & Recent Jobs";
            title.Font = new Font("Segoe UI", 12.5F, FontStyle.Bold);
            title.ForeColor = TextPrimary;
            title.AutoSize = true;
            title.Location = new Point(16, 12);

            _lblQueueSummary = new Label();
            _lblQueueSummary.Text = "Connecting to shared PostgreSQL job queue...";
            _lblQueueSummary.Font = new Font("Segoe UI", 9F, FontStyle.Regular);
            _lblQueueSummary.ForeColor = TextSecondary;
            _lblQueueSummary.AutoSize = true;
            _lblQueueSummary.Location = new Point(16, 40);

            _btnQueuePoll = CreateButton("Check Queue Now", AccentTealBtn, 140);
            _btnQueuePoll.Height = 30;
            _btnQueuePoll.Location = new Point(pnlTop.Width - 516, 22);
            _btnQueuePoll.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _btnQueuePoll.Click += new EventHandler(BtnQueuePoll_Click);

            _btnQueueRefresh = CreateButton("Refresh", BtnNeutral, 86);
            _btnQueueRefresh.Height = 30;
            _btnQueueRefresh.Location = new Point(pnlTop.Width - 368, 22);
            _btnQueueRefresh.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _btnQueueRefresh.Click += new EventHandler(delegate(object s, EventArgs e) { RefreshStatus(); });

            _btnQueueOtp = CreateButton("Submit OTP", BtnNeutral, 108);
            _btnQueueOtp.Height = 30;
            _btnQueueOtp.Location = new Point(pnlTop.Width - 274, 22);
            _btnQueueOtp.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _btnQueueOtp.Click += new EventHandler(BtnQueueSubmitOtp_Click);

            _btnQueueCancel = CreateButton("Cancel Selected", BtnDanger, 132);
            _btnQueueCancel.Height = 30;
            _btnQueueCancel.Location = new Point(pnlTop.Width - 158, 22);
            _btnQueueCancel.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _btnQueueCancel.Click += new EventHandler(BtnQueueCancel_Click);

            pnlTop.Controls.AddRange(new Control[] {
                title, _lblQueueSummary, _btnQueuePoll, _btnQueueRefresh, _btnQueueOtp, _btnQueueCancel
            });

            Panel pnlListWrap = new Panel();
            pnlListWrap.Dock = DockStyle.Fill;
            pnlListWrap.Padding = new Padding(16, 0, 16, 16);

            _lvQueue = new ListView();
            _lvQueue.Dock = DockStyle.Fill;
            _lvQueue.View = View.Details;
            _lvQueue.FullRowSelect = true;
            _lvQueue.MultiSelect = false;
            _lvQueue.HideSelection = false;
            _lvQueue.GridLines = false;
            _lvQueue.OwnerDraw = true;
            _lvQueue.BackColor = BgInput;
            _lvQueue.ForeColor = TextPrimary;
            _lvQueue.BorderStyle = BorderStyle.FixedSingle;
            _lvQueue.Font = new Font("Segoe UI", 9F, FontStyle.Regular);
            _lvQueue.DrawColumnHeader += new DrawListViewColumnHeaderEventHandler(delegate(object s, DrawListViewColumnHeaderEventArgs pe)
            {
                using (SolidBrush hdrBg = new SolidBrush(BgSurface))
                using (Pen linePen = new Pen(BorderSubtle, 1))
                {
                    pe.Graphics.FillRectangle(hdrBg, pe.Bounds);
                    pe.Graphics.DrawLine(linePen, pe.Bounds.Left, pe.Bounds.Bottom - 1, pe.Bounds.Right, pe.Bounds.Bottom - 1);
                }
                TextRenderer.DrawText(
                    pe.Graphics,
                    pe.Header.Text,
                    new Font("Segoe UI", 8.25F, FontStyle.Bold),
                    new Rectangle(pe.Bounds.X + 8, pe.Bounds.Y, Math.Max(1, pe.Bounds.Width - 12), pe.Bounds.Height),
                    TextMuted,
                    TextFormatFlags.VerticalCenter | TextFormatFlags.Left | TextFormatFlags.EndEllipsis
                );
            });
            _lvQueue.DrawItem += new DrawListViewItemEventHandler(delegate(object s, DrawListViewItemEventArgs pe)
            {
                // DrawSubItem handles full row painting cleanly
            });
            _lvQueue.DrawSubItem += new DrawListViewSubItemEventHandler(delegate(object s, DrawListViewSubItemEventArgs pe)
            {
                bool selected = pe.Item != null && pe.Item.Selected;
                Color rowBg = selected ? Color.FromArgb(20, 42, 58) : ((pe.ItemIndex % 2 == 0) ? BgInput : BgSurface);
                using (SolidBrush bgBrush = new SolidBrush(rowBg))
                using (Pen sepPen = new Pen(Color.FromArgb(22, 31, 44), 1))
                {
                    pe.Graphics.FillRectangle(bgBrush, pe.Bounds);
                    pe.Graphics.DrawLine(sepPen, pe.Bounds.Left, pe.Bounds.Bottom - 1, pe.Bounds.Right, pe.Bounds.Bottom - 1);
                }
                Color fg = (pe.ColumnIndex == 2 && pe.Item != null) ? pe.Item.ForeColor : (pe.ColumnIndex == 0 ? TextMuted : TextPrimary);
                TextRenderer.DrawText(
                    pe.Graphics,
                    pe.SubItem != null ? pe.SubItem.Text : "",
                    pe.Item != null && pe.ColumnIndex == 1 ? new Font("Segoe UI", 9F, FontStyle.Bold) : _lvQueue.Font,
                    new Rectangle(pe.Bounds.X + 8, pe.Bounds.Y, Math.Max(1, pe.Bounds.Width - 12), pe.Bounds.Height),
                    fg,
                    TextFormatFlags.VerticalCenter | TextFormatFlags.Left | TextFormatFlags.EndEllipsis
                );
            });

            _lvQueue.Columns.Add("ID", 68);
            _lvQueue.Columns.Add("Scraper", 140);
            _lvQueue.Columns.Add("Status", 108);
            _lvQueue.Columns.Add("Progress", 120);
            _lvQueue.Columns.Add("Source", 160);
            _lvQueue.Columns.Add("Executor", 110);
            _lvQueue.Columns.Add("Updated", 90);
            _lvQueue.Columns.Add("Detail / Error", 280);

            pnlListWrap.Controls.Add(_lvQueue);
            _tabQueue.Controls.Add(pnlListWrap);
            _tabQueue.Controls.Add(pnlTop);
        }

        private void BuildWorkersTab()
        {
            Panel root = new Panel();
            root.Dock = DockStyle.Fill;
            root.AutoScroll = true;
            root.Padding = new Padding(20);
            root.BackColor = BgBase;

            Label hdr = new Label();
            hdr.Text = "Marketplace Workers";
            hdr.Font = new Font("Segoe UI", 13F, FontStyle.Bold);
            hdr.ForeColor = TextPrimary;
            hdr.AutoSize = true;
            hdr.Location = new Point(20, 16);

            Label sub = new Label();
            sub.Text = "Launch or stop any of the 7 desktop scrapers directly. Queued web console jobs also dispatch automatically.";
            sub.ForeColor = TextSecondary;
            sub.AutoSize = true;
            sub.Location = new Point(20, 42);

            // Card 1: Flipkart Seller Hub Quick Actions
            Panel cardFk = CreateSectionPanel(20, 74, 880, 108, "Flipkart Seller Hub Workers");

            _btnWOffers = CreateButton("Start Offers", BtnNeutral, 126);
            _btnWOffers.Location = new Point(16, 44);
            _btnWOffers.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("offers/start"); });

            _btnWPrices = CreateButton("Start Prices", BtnNeutral, 126);
            _btnWPrices.Location = new Point(150, 44);
            _btnWPrices.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("prices/start"); });

            _btnWRecalls = CreateButton("Start FBF Recall", BtnNeutral, 136);
            _btnWRecalls.Location = new Point(284, 44);
            _btnWRecalls.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("recalls/start"); });

            _btnWActiveListings = CreateButton("Start Active Listings", BtnNeutral, 162);
            _btnWActiveListings.Location = new Point(428, 44);
            _btnWActiveListings.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("active-listings/start"); });

            _btnWPipeline = CreateButton("Full Pipeline", AccentTealBtn, 128);
            _btnWPipeline.Location = new Point(598, 44);
            _btnWPipeline.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("pipeline/start"); });

            _btnWStopAll = CreateButton("Stop All", BtnDanger, 108);
            _btnWStopAll.Location = new Point(734, 44);
            _btnWStopAll.Click += new EventHandler(delegate(object s, EventArgs e) { StopActiveWorkers(); });

            cardFk.Controls.AddRange(new Control[] {
                _btnWOffers, _btnWPrices, _btnWRecalls, _btnWActiveListings, _btnWPipeline, _btnWStopAll
            });

            // Card 2: Amazon ASIN Scraper
            Panel cardAmz = CreateSectionPanel(20, 196, 880, 118, "Amazon ASIN Scraper");

            Label lblAsin = new Label() { Text = "ASINs (10-char IDs, comma or space separated):", ForeColor = TextSecondary, AutoSize = true, Location = new Point(16, 38) };
            _txtAmazonAsins = CreateInputBox("", 380, new Point(16, 60));

            Label lblAmzMode = new Label() { Text = "Mode:", ForeColor = TextSecondary, AutoSize = true, Location = new Point(410, 38) };
            _cmbAmazonMode = new ComboBox();
            _cmbAmazonMode.DropDownStyle = ComboBoxStyle.DropDownList;
            _cmbAmazonMode.Items.AddRange(new object[] { "fast", "browser" });
            _cmbAmazonMode.SelectedIndex = 0;
            _cmbAmazonMode.BackColor = BgInput;
            _cmbAmazonMode.ForeColor = TextPrimary;
            _cmbAmazonMode.Location = new Point(410, 60);
            _cmbAmazonMode.Width = 105;

            Label lblAmzW = new Label() { Text = "Workers:", ForeColor = TextSecondary, AutoSize = true, Location = new Point(528, 38) };
            _numAmazonWorkers = new NumericUpDown();
            _numAmazonWorkers.Minimum = 1; _numAmazonWorkers.Maximum = 8; _numAmazonWorkers.Value = 3;
            _numAmazonWorkers.BackColor = BgInput; _numAmazonWorkers.ForeColor = TextPrimary;
            _numAmazonWorkers.Location = new Point(528, 60);
            _numAmazonWorkers.Width = 68;

            _btnStartAmazon = CreateButton("Start Amazon ASINs", AccentTealBtn, 170);
            _btnStartAmazon.Location = new Point(620, 54);
            _btnStartAmazon.Click += new EventHandler(BtnStartAmazon_Click);

            cardAmz.Controls.AddRange(new Control[] {
                lblAsin, _txtAmazonAsins, lblAmzMode, _cmbAmazonMode, lblAmzW, _numAmazonWorkers, _btnStartAmazon
            });

            // Card 3: Myntra Catalog Scraper
            Panel cardMyn = CreateSectionPanel(20, 328, 880, 114, "Myntra Catalog Scraper");

            Label lblMynUrl = new Label() { Text = "Category or search URL (optional — leave blank for saved targets):", ForeColor = TextSecondary, AutoSize = true, Location = new Point(16, 36) };
            _txtMyntraUrl = CreateInputBox("", 495, new Point(16, 58));

            Label lblMynPages = new Label() { Text = "Max Pages:", ForeColor = TextSecondary, AutoSize = true, Location = new Point(528, 36) };
            _numMyntraPages = new NumericUpDown();
            _numMyntraPages.Minimum = 1; _numMyntraPages.Maximum = 50; _numMyntraPages.Value = 5;
            _numMyntraPages.BackColor = BgInput; _numMyntraPages.ForeColor = TextPrimary;
            _numMyntraPages.Location = new Point(528, 58);
            _numMyntraPages.Width = 68;

            _btnStartMyntra = CreateButton("Start Myntra Scrape", AccentTealBtn, 170);
            _btnStartMyntra.Location = new Point(620, 52);
            _btnStartMyntra.Click += new EventHandler(BtnStartMyntra_Click);

            cardMyn.Controls.AddRange(new Control[] {
                lblMynUrl, _txtMyntraUrl, lblMynPages, _numMyntraPages, _btnStartMyntra
            });

            // Card 4: Product Reviews Scraper
            Panel cardRev = CreateSectionPanel(20, 456, 880, 118, "Product Reviews Scraper");

            Label lblRevMp = new Label() { Text = "Marketplace:", ForeColor = TextSecondary, AutoSize = true, Location = new Point(16, 36) };
            _cmbReviewsMp = new ComboBox();
            _cmbReviewsMp.DropDownStyle = ComboBoxStyle.DropDownList;
            _cmbReviewsMp.Items.AddRange(new object[] { "flipkart", "amazon" });
            _cmbReviewsMp.SelectedIndex = 0;
            _cmbReviewsMp.BackColor = BgInput;
            _cmbReviewsMp.ForeColor = TextPrimary;
            _cmbReviewsMp.Location = new Point(16, 58);
            _cmbReviewsMp.Width = 105;

            Label lblRevIds = new Label() { Text = "FSNs / ASINs / URLs (comma separated):", ForeColor = TextSecondary, AutoSize = true, Location = new Point(136, 36) };
            _txtReviewsIds = CreateInputBox("", 375, new Point(136, 58));

            Label lblRevDays = new Label() { Text = "Lookback Days:", ForeColor = TextSecondary, AutoSize = true, Location = new Point(528, 36) };
            _numReviewsDays = new NumericUpDown();
            _numReviewsDays.Minimum = 1; _numReviewsDays.Maximum = 3650; _numReviewsDays.Value = 90;
            _numReviewsDays.BackColor = BgInput; _numReviewsDays.ForeColor = TextPrimary;
            _numReviewsDays.Location = new Point(528, 58);
            _numReviewsDays.Width = 72;

            _btnStartReviews = CreateButton("Start Reviews Scrape", AccentTealBtn, 170);
            _btnStartReviews.Location = new Point(620, 52);
            _btnStartReviews.Click += new EventHandler(BtnStartReviews_Click);

            cardRev.Controls.AddRange(new Control[] {
                lblRevMp, _cmbReviewsMp, lblRevIds, _txtReviewsIds, lblRevDays, _numReviewsDays, _btnStartReviews
            });

            root.Controls.AddRange(new Control[] { hdr, sub, cardFk, cardAmz, cardMyn, cardRev });
            _tabWorkers.Controls.Add(root);
        }

        private void BuildSchedulerTab()
        {
            Panel pnl = new Panel();
            pnl.Dock = DockStyle.Fill;
            pnl.Padding = new Padding(30);

            Label title = new Label();
            title.Text = "Automated Background Scheduler";
            title.Font = new Font("Segoe UI", 13.5F, FontStyle.Bold);
            title.ForeColor = TextPrimary;
            title.AutoSize = true;
            title.Location = new Point(30, 20);

            Label desc = new Label();
            desc.Text = "Configure daily times when the worker will automatically run Flipkart Offer and Price scraping.\nAll data is pushed in real time into the shared PostgreSQL database.";
            desc.ForeColor = TextSecondary;
            desc.AutoSize = true;
            desc.Location = new Point(30, 52);

            _chkSchedulerEnabled = new CheckBox();
            _chkSchedulerEnabled.Text = "Enable Automated Daily Scheduling";
            _chkSchedulerEnabled.Checked = true;
            _chkSchedulerEnabled.Font = new Font("Segoe UI", 10F, FontStyle.Bold);
            _chkSchedulerEnabled.ForeColor = AccentTeal;
            _chkSchedulerEnabled.AutoSize = true;
            _chkSchedulerEnabled.Location = new Point(30, 108);

            Label lblOffer = new Label();
            lblOffer.Text = "Daily Offer Scrape Time (IST):";
            lblOffer.ForeColor = TextPrimary;
            lblOffer.Location = new Point(30, 155);
            lblOffer.AutoSize = true;

            _txtOfferTime = CreateInputBox("09:00", 100, new Point(240, 152));

            Label lblPrice = new Label();
            lblPrice.Text = "Daily Price Scrape Time (IST):";
            lblPrice.ForeColor = TextPrimary;
            lblPrice.Location = new Point(30, 195);
            lblPrice.AutoSize = true;

            _txtPriceTime = CreateInputBox("11:00", 100, new Point(240, 192));

            _lblNextSchedule = new Label();
            _lblNextSchedule.Text = "Configured Schedule: Offers @ 09:00 AM IST | Prices @ 11:00 AM IST";
            _lblNextSchedule.ForeColor = AccentTeal;
            _lblNextSchedule.AutoSize = true;
            _lblNextSchedule.Location = new Point(30, 240);

            _btnSaveSchedule = CreateButton("Save Scheduler Configuration", AccentTealBtn, 230);
            _btnSaveSchedule.Location = new Point(30, 280);
            _btnSaveSchedule.Click += new EventHandler(BtnSaveSchedule_Click);

            pnl.Controls.AddRange(new Control[] {
                title, desc, _chkSchedulerEnabled, lblOffer, _txtOfferTime, lblPrice, _txtPriceTime, _lblNextSchedule, _btnSaveSchedule
            });
            _tabScheduler.Controls.Add(pnl);
        }

        private void BuildSellerTab()
        {
            Panel pnl = new Panel();
            pnl.Dock = DockStyle.Fill;
            pnl.AutoScroll = true;
            pnl.Padding = new Padding(28);

            Label title = new Label();
            title.Text = "Flipkart Seller Hub Credentials & Long-Term Session";
            title.Font = new Font("Segoe UI", 13.5F, FontStyle.Bold);
            title.ForeColor = TextPrimary;
            title.AutoSize = true;
            title.Location = new Point(28, 18);

            Label desc = new Label();
            desc.Text = "Save your Flipkart Seller credentials (encrypted with Windows DPAPI) and persistent session cookies.\nCookies & credentials survive app restarts and updates automatically; Chrome login windows auto-close after saving.";
            desc.ForeColor = TextSecondary;
            desc.AutoSize = true;
            desc.Location = new Point(28, 48);

            // Session Status Card
            Panel statusCard = CreateSectionPanel(28, 96, 780, 114, "Current Session & Cookie Health");

            _lblSellerStatus = new Label();
            _lblSellerStatus.Text = "Session Status: Checking...";
            _lblSellerStatus.Font = new Font("Segoe UI", 10.5F, FontStyle.Bold);
            _lblSellerStatus.ForeColor = StatusWarn;
            _lblSellerStatus.AutoSize = true;
            _lblSellerStatus.Location = new Point(16, 42);

            _lblSellerLastLogin = new Label();
            _lblSellerLastLogin.Text = "Account: -- | Saved Cookies: 0";
            _lblSellerLastLogin.ForeColor = TextSecondary;
            _lblSellerLastLogin.AutoSize = true;
            _lblSellerLastLogin.Location = new Point(16, 66);

            _lblSellerCredStatus = new Label();
            _lblSellerCredStatus.Text = "Saved Credentials: Checking...";
            _lblSellerCredStatus.ForeColor = AccentTeal;
            _lblSellerCredStatus.AutoSize = true;
            _lblSellerCredStatus.Location = new Point(16, 86);

            statusCard.Controls.AddRange(new Control[] {
                _lblSellerStatus, _lblSellerLastLogin, _lblSellerCredStatus
            });

            // Saved Flipkart Credentials Card
            Panel credCard = CreateSectionPanel(28, 224, 780, 188, "Save Flipkart Seller Credentials (Encrypted Long-Term)");

            Label lblEmail = new Label();
            lblEmail.Text = "Flipkart Seller Email / Phone:";
            lblEmail.ForeColor = TextSecondary;
            lblEmail.AutoSize = true;
            lblEmail.Location = new Point(16, 42);

            _txtSellerEmail = CreateInputBox("", 350, new Point(16, 64));

            Label lblPass = new Label();
            lblPass.Text = "Flipkart Seller Password:";
            lblPass.ForeColor = TextSecondary;
            lblPass.AutoSize = true;
            lblPass.Location = new Point(386, 42);

            _txtSellerPassword = CreateInputBox("", 365, new Point(386, 64));
            _txtSellerPassword.PasswordChar = '*';

            _btnSaveSellerCreds = CreateButton("Save Flipkart Login (Encrypted)", AccentTealBtn, 250);
            _btnSaveSellerCreds.Location = new Point(16, 108);
            _btnSaveSellerCreds.Click += new EventHandler(BtnSaveSellerCreds_Click);

            Label credHint = new Label();
            credHint.Text = "Stored locally with Windows DPAPI encryption in data\\ and backed up under %LocalAppData%\\FlipkartScraperWorker.";
            credHint.ForeColor = TextSecondary;
            credHint.AutoSize = true;
            credHint.Location = new Point(16, 154);

            credCard.Controls.AddRange(new Control[] {
                lblEmail, _txtSellerEmail, lblPass, _txtSellerPassword, _btnSaveSellerCreds, credHint
            });

            // Session Action Buttons
            _btnAutoSellerLogin = CreateButton("Auto Login & Save Cookies", AccentTealBtn, 210);
            _btnAutoSellerLogin.Location = new Point(28, 430);
            _btnAutoSellerLogin.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("sessions/flipkart/login", "{\"mode\":\"auto\"}"); });

            _btnLaunchSellerHub = CreateButton("Open Chrome (Manual Login)", BtnNeutral, 220);
            _btnLaunchSellerHub.Location = new Point(250, 430);
            _btnLaunchSellerHub.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("sessions/flipkart/login", "{\"mode\":\"manual\"}"); });

            _btnValidateSeller = CreateButton("Check Saved Session", BtnNeutral, 170);
            _btnValidateSeller.Location = new Point(482, 430);
            _btnValidateSeller.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("sessions/flipkart/validate", "{}"); });

            _btnSyncSellerCookies = CreateButton("Sync Agent & Config", BtnNeutral, 146);
            _btnSyncSellerCookies.Location = new Point(664, 430);
            _btnSyncSellerCookies.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("agent/sync", "{}"); });

            pnl.Controls.AddRange(new Control[] {
                title, desc, statusCard, credCard,
                _btnAutoSellerLogin, _btnLaunchSellerHub, _btnValidateSeller, _btnSyncSellerCookies
            });
            _tabSeller.Controls.Add(pnl);
        }

        private void BuildSettingsTab()
        {
            Panel pnl = new Panel();
            pnl.Dock = DockStyle.Fill;
            pnl.Padding = new Padding(30);

            Label title = new Label();
            title.Text = "Worker Configuration & PostgreSQL Settings";
            title.Font = new Font("Segoe UI", 13.5F, FontStyle.Bold);
            title.ForeColor = TextPrimary;
            title.AutoSize = true;
            title.Location = new Point(30, 20);

            Label lblSrv = new Label();
            lblSrv.Text = "Web Server URL (shared control plane):";
            lblSrv.ForeColor = TextSecondary;
            lblSrv.Location = new Point(30, 54);
            lblSrv.AutoSize = true;

            _txtServerUrl = CreateInputBox(_serverUrl, 640, new Point(30, 76));

            Label lblDb = new Label();
            lblDb.Text = "PostgreSQL Connection String (leave blank if granted by server):";
            lblDb.ForeColor = TextSecondary;
            lblDb.Location = new Point(30, 114);
            lblDb.AutoSize = true;

            _txtDbUrl = CreateInputBox("", 640, new Point(30, 136));

            _btnTestDb = CreateButton("Test DB Connection", BtnNeutral, 180);
            _btnTestDb.Location = new Point(684, 132);
            _btnTestDb.Click += new EventHandler(BtnTestDb_Click);

            Label lblW = new Label();
            lblW.Text = "Price Scraper Workers (Concurrency):";
            lblW.ForeColor = TextPrimary;
            lblW.Location = new Point(30, 178);
            lblW.AutoSize = true;

            _numWorkers = new NumericUpDown();
            _numWorkers.Minimum = 1; _numWorkers.Maximum = 8; _numWorkers.Value = 3;
            _numWorkers.Location = new Point(270, 176);
            _numWorkers.BackColor = BgInput;
            _numWorkers.ForeColor = TextPrimary;

            Label lblB = new Label();
            lblB.Text = "Price Batch Size:";
            lblB.ForeColor = TextPrimary;
            lblB.Location = new Point(30, 214);
            lblB.AutoSize = true;

            _numBatchSize = new NumericUpDown();
            _numBatchSize.Minimum = 10; _numBatchSize.Maximum = 200; _numBatchSize.Value = 60;
            _numBatchSize.Location = new Point(270, 212);
            _numBatchSize.BackColor = BgInput;
            _numBatchSize.ForeColor = TextPrimary;

            Label lblStg = new Label();
            lblStg.Text = "Local Staging & Downloads (Downloads auto-deleted after DB ingest):";
            lblStg.ForeColor = TextSecondary;
            lblStg.Location = new Point(30, 250);
            lblStg.AutoSize = true;

            _txtStagingPath = CreateInputBox(Path.Combine(ResolveAppDataDir(), "staging"), 500, new Point(30, 272));
            _txtStagingPath.ReadOnly = true;

            _btnOpenStagingDir = CreateButton("Open Staging Folder", BtnNeutral, 160);
            _btnOpenStagingDir.Location = new Point(544, 268);
            _btnOpenStagingDir.Click += new EventHandler(delegate(object s, EventArgs e) {
                if (!Directory.Exists(_txtStagingPath.Text)) Directory.CreateDirectory(_txtStagingPath.Text);
                Process.Start("explorer.exe", _txtStagingPath.Text);
            });

            Label lblDl = new Label();
            lblDl.Text = "Worker Downloads Directory (Transient files wiped after each scrape):";
            lblDl.ForeColor = TextSecondary;
            lblDl.Location = new Point(30, 308);
            lblDl.AutoSize = true;

            _txtDownloadsPath = CreateInputBox(Path.Combine(ResolveAppDataDir(), "downloads"), 500, new Point(30, 330));
            _txtDownloadsPath.ReadOnly = true;

            _btnOpenDownloadsDir = CreateButton("Open Downloads Folder", BtnNeutral, 175);
            _btnOpenDownloadsDir.Location = new Point(544, 326);
            _btnOpenDownloadsDir.Click += new EventHandler(delegate(object s, EventArgs e) {
                if (!Directory.Exists(_txtDownloadsPath.Text)) Directory.CreateDirectory(_txtDownloadsPath.Text);
                Process.Start("explorer.exe", _txtDownloadsPath.Text);
            });

            _btnSaveSettings = CreateButton("Save Settings", AccentTealBtn, 160);
            _btnSaveSettings.Location = new Point(30, 378);
            _btnSaveSettings.Click += new EventHandler(BtnSaveSettings_Click);

            _btnCheckUpdates = CreateButton("Check for Updates", BtnNeutral, 180);
            _btnCheckUpdates.Location = new Point(204, 378);
            _btnCheckUpdates.Click += new EventHandler(BtnCheckUpdates_Click);

            _lblUpdateStatus = new Label();
            _lblUpdateStatus.Text = "Server: " + _serverUrl + " | Checking worker version...";
            _lblUpdateStatus.ForeColor = TextSecondary;
            _lblUpdateStatus.Location = new Point(30, 424);
            _lblUpdateStatus.AutoSize = true;

            pnl.Controls.AddRange(new Control[] {
                title, lblSrv, _txtServerUrl, lblDb, _txtDbUrl, _btnTestDb, lblW, _numWorkers, lblB, _numBatchSize,
                lblStg, _txtStagingPath, _btnOpenStagingDir, lblDl, _txtDownloadsPath, _btnOpenDownloadsDir,
                _btnSaveSettings, _btnCheckUpdates, _lblUpdateStatus
            });
            _tabSettings.Controls.Add(pnl);
        }

        private Panel CreateCard(string title, string initialVal, Color valColor, out Label valLabel)
        {
            Panel p = new Panel();
            p.BackColor = BgCard;
            p.Padding = new Padding(14, 10, 12, 10);
            Color stripeColor = valColor == TextPrimary ? BorderStrong : valColor;
            p.Paint += new PaintEventHandler(delegate(object s, PaintEventArgs pe)
            {
                using (Pen borderPen = new Pen(BorderSubtle, 1))
                using (SolidBrush stripe = new SolidBrush(stripeColor))
                {
                    pe.Graphics.DrawRectangle(borderPen, 0, 0, p.Width - 1, p.Height - 1);
                    pe.Graphics.FillRectangle(stripe, 0, 0, 3, p.Height);
                }
            });

            Label lblT = new Label();
            lblT.Text = title;
            lblT.Font = new Font("Segoe UI", 8F, FontStyle.Regular);
            lblT.ForeColor = TextMuted;
            lblT.Dock = DockStyle.Top;
            lblT.Height = 18;
            lblT.AutoEllipsis = true;

            Label lblV = new Label();
            lblV.Text = initialVal;
            lblV.Font = new Font("Segoe UI", 14.5F, FontStyle.Bold);
            lblV.ForeColor = valColor;
            lblV.Dock = DockStyle.Bottom;
            lblV.Height = 34;
            lblV.AutoEllipsis = true;

            p.Controls.Add(lblV);
            p.Controls.Add(lblT);
            valLabel = lblV;
            return p;
        }

        private Panel CreateSectionPanel(int x, int y, int w, int h, string heading)
        {
            Panel p = new Panel();
            p.Location = new Point(x, y);
            p.Size = new Size(w, h);
            p.BackColor = BgCard;
            p.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            p.Paint += new PaintEventHandler(delegate(object s, PaintEventArgs pe)
            {
                using (Pen borderPen = new Pen(BorderSubtle, 1))
                {
                    pe.Graphics.DrawRectangle(borderPen, 0, 0, p.Width - 1, p.Height - 1);
                }
            });

            Label lbl = new Label();
            lbl.Text = heading;
            lbl.Font = new Font("Segoe UI", 10F, FontStyle.Bold);
            lbl.ForeColor = TextPrimary;
            lbl.AutoSize = true;
            lbl.Location = new Point(16, 12);
            p.Controls.Add(lbl);
            return p;
        }

        private TextBox CreateInputBox(string initialText, int width, Point loc)
        {
            TextBox tb = new TextBox();
            tb.Text = initialText;
            tb.Size = new Size(width, 26);
            tb.Location = loc;
            tb.BackColor = BgInput;
            tb.ForeColor = TextPrimary;
            tb.BorderStyle = BorderStyle.FixedSingle;
            tb.Font = new Font("Segoe UI", 9.25F, FontStyle.Regular);
            return tb;
        }

        private Button CreateButton(string text, Color bg, int width)
        {
            Button b = new Button();
            b.Text = text;
            b.Size = new Size(width, 34);
            b.FlatStyle = FlatStyle.Flat;
            b.BackColor = bg;
            b.ForeColor = TextPrimary;
            b.Font = new Font("Segoe UI", 8.75F, FontStyle.Bold);
            b.FlatAppearance.BorderColor = (bg == AccentTealBtn) ? AccentTeal : ((bg == BtnDanger) ? Color.FromArgb(220, 38, 38) : BorderStrong);
            b.FlatAppearance.BorderSize = 1;
            b.FlatAppearance.MouseOverBackColor = (bg == AccentTealBtn) ? Color.FromArgb(13, 148, 136) : ((bg == BtnDanger) ? Color.FromArgb(185, 28, 28) : BtnHover);
            b.FlatAppearance.MouseDownBackColor = bg;
            b.Cursor = Cursors.Hand;
            return b;
        }

        // =========================================================================
        // Background Process & Engine Management
        // =========================================================================

        private void KillStaleEngineInBaseDir(string baseDir)
        {
            if (string.IsNullOrEmpty(baseDir)) return;
            string normBase = baseDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
            try
            {
                Process[] procs = Process.GetProcessesByName("node");
                foreach (Process p in procs)
                {
                    try
                    {
                        string exePath = p.MainModule != null ? p.MainModule.FileName : "";
                        if (!string.IsNullOrEmpty(exePath) && exePath.StartsWith(normBase, StringComparison.OrdinalIgnoreCase))
                        {
                            AppendLog("WARN", "Stopping stale engine process (PID " + p.Id + ") before starting fresh engine.", StatusWarn);
                            p.Kill();
                            p.WaitForExit(3000);
                        }
                    }
                    catch { }
                    finally
                    {
                        try { p.Dispose(); } catch { }
                    }
                }
            }
            catch { }
        }

        private void StartBackgroundEngine()
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;

            // Clean up any orphaned engine process from this installation directory to prevent port 48291 conflicts.
            KillStaleEngineInBaseDir(baseDir);

            // 1. Locate Node.js Runtime
            string nodeExe = Path.Combine(baseDir, "engine", "runtime", "node.exe");
            if (!File.Exists(nodeExe)) nodeExe = Path.Combine(baseDir, "runtime", "node.exe");
            if (!File.Exists(nodeExe)) nodeExe = Path.Combine(baseDir, "node.exe");
            if (!File.Exists(nodeExe)) nodeExe = FindOnPath("node.exe");

            if (string.IsNullOrEmpty(nodeExe) || !File.Exists(nodeExe))
            {
                AppendLog("ERROR", "Node.js runtime was not found. Please verify engine\\runtime\\node.exe exists.", Color.Red);
                return;
            }

            // 2. Locate Server Script
            string serverScript = Path.Combine(baseDir, "engine", "src", "server.js");
            if (!File.Exists(serverScript)) serverScript = Path.Combine(baseDir, "src", "server.js");
            if (!File.Exists(serverScript)) serverScript = Path.Combine(baseDir, "desktop-worker", "src", "server.js");

            if (!File.Exists(serverScript))
            {
                AppendLog("ERROR", "Server script was not found in application directory.", Color.Red);
                return;
            }

            AppendLog("INFO", "Starting Flipkart Scraper Worker engine on port " + _port + "...", Color.Cyan);

            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = nodeExe;
                psi.Arguments = "\"" + serverScript + "\"";
                psi.WorkingDirectory = baseDir;
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;

                // Pass environment variables if configured externally
                string envDbUrl = Environment.GetEnvironmentVariable("DATABASE_URL");
                if (!string.IsNullOrEmpty(envDbUrl))
                {
                    psi.EnvironmentVariables["DATABASE_URL"] = envDbUrl;
                }
                psi.EnvironmentVariables["DESKTOP_PORT"] = _port.ToString();
                psi.EnvironmentVariables["WORKER_DATA_DIR"] = ResolveAppDataDir();

                _engineProcess = new Process();
                _engineProcess.StartInfo = psi;
                _engineProcess.EnableRaisingEvents = true;
                _engineProcess.OutputDataReceived += new DataReceivedEventHandler(OnEngineOutput);
                _engineProcess.ErrorDataReceived += new DataReceivedEventHandler(OnEngineOutput);
                _engineProcess.Exited += new EventHandler(delegate(object sender, EventArgs ev)
                {
                    if (_shuttingDown) return;
                    try
                    {
                        this.BeginInvoke(new Action(delegate()
                        {
                            if (_lblEngineStatus != null)
                            {
                                _lblEngineStatus.Text = "● Engine: Stopped";
                                _lblEngineStatus.ForeColor = StatusErr;
                            }
                            AppendLog("WARN", "Background engine process exited unexpectedly.", StatusWarn);
                        }));
                    }
                    catch { }
                });

                _engineProcess.Start();
                _engineProcess.BeginOutputReadLine();
                _engineProcess.BeginErrorReadLine();

                _lblEngineStatus.Text = "● Engine: Active (Port " + _port + ")";
                _lblEngineStatus.ForeColor = Color.FromArgb(16, 185, 129);
            }
            catch (Exception ex)
            {
                AppendLog("ERROR", "Failed to launch worker engine: " + ex.Message, Color.Red);
                _lblEngineStatus.Text = "● Engine: Failed";
                _lblEngineStatus.ForeColor = Color.Red;
            }
        }

        private static string FormatEngineLogLine(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return raw;
            string trimmed = raw.Trim();
            if (trimmed.StartsWith("{") && trimmed.EndsWith("}"))
            {
                Dictionary<string, object> obj = SafeParseJson(trimmed);
                if (obj != null && obj.ContainsKey("msg"))
                {
                    int lvl = SafeInt(obj, "level", 30);
                    string tag = lvl >= 50 ? "[ERROR]" : (lvl >= 40 ? "[WARN]" : "[INFO]");
                    string msg = SafeStr(obj, "msg", "");
                    string target = SafeStr(obj, "target", "");
                    string errTxt = SafeStr(obj, "err", "");
                    if (!string.IsNullOrEmpty(target)) msg = msg + " (" + target + ")";
                    if (!string.IsNullOrEmpty(errTxt)) msg = msg + " — " + errTxt;
                    return tag + " " + msg;
                }
            }
            return raw;
        }

        private void OnEngineOutput(object sender, DataReceivedEventArgs e)
        {
            if (string.IsNullOrEmpty(e.Data)) return;

            string line = FormatEngineLogLine(e.Data);
            Color color = TextSecondary;

            if (line.Contains("[ERROR]") || line.Contains("Error:") || line.Contains("failed"))
                color = StatusErr;
            else if (line.Contains("[STAGING]") || line.Contains("✓") || line.Contains("flushed to DB") || line.Contains("success"))
                color = StatusOk;
            else if (line.Contains("[PROGRESS]") || line.Contains("Batch") || line.Contains("Scraping"))
                color = AccentTeal;
            else if (line.Contains("[WARN]") || line.Contains("warning"))
                color = StatusWarn;

            AppendLog("", line, color);
        }

        private void AppendLog(string prefix, string message, Color color)
        {
            if (this.InvokeRequired)
            {
                this.BeginInvoke(new Action<string, string, Color>(AppendLog), prefix, message, color);
                return;
            }

            string timestamp = DateTime.Now.ToString("HH:mm:ss");
            string line = string.IsNullOrEmpty(prefix)
                ? string.Format("[{0}] {1}\n", timestamp, message)
                : string.Format("[{0}] [{1}] {2}\n", timestamp, prefix, message);

            _rtbLog.SelectionStart = _rtbLog.TextLength;
            _rtbLog.SelectionLength = 0;
            _rtbLog.SelectionColor = color;
            _rtbLog.AppendText(line);
            _rtbLog.SelectionColor = _rtbLog.ForeColor;

            if (_chkAutoScroll.Checked)
            {
                _rtbLog.ScrollToCaret();
            }
        }

        private static string FindOnPath(string exeName)
        {
            string pathEnv = Environment.GetEnvironmentVariable("PATH");
            if (string.IsNullOrEmpty(pathEnv)) return null;
            string[] dirs = pathEnv.Split(';');
            foreach (string d in dirs)
            {
                try
                {
                    string full = Path.Combine(d.Trim(), exeName);
                    if (File.Exists(full)) return full;
                }
                catch { }
            }
            return null;
        }

        // =========================================================================
        // HTTP API & Polling
        // =========================================================================

        private static Dictionary<string, object> SafeParseJson(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return new Dictionary<string, object>();
            try
            {
                JavaScriptSerializer js = new JavaScriptSerializer();
                Dictionary<string, object> parsed = js.Deserialize<Dictionary<string, object>>(raw);
                return parsed != null ? parsed : new Dictionary<string, object>();
            }
            catch
            {
                return new Dictionary<string, object>();
            }
        }

        private static Dictionary<string, object> SafeDict(Dictionary<string, object> parent, string key)
        {
            if (parent == null || !parent.ContainsKey(key) || parent[key] == null) return null;
            return parent[key] as Dictionary<string, object>;
        }

        private static string SafeStr(Dictionary<string, object> parent, string key, string fallback)
        {
            if (parent == null || !parent.ContainsKey(key) || parent[key] == null) return fallback;
            return Convert.ToString(parent[key]);
        }

        private static int SafeInt(Dictionary<string, object> parent, string key, int fallback)
        {
            if (parent == null || !parent.ContainsKey(key) || parent[key] == null) return fallback;
            try { return Convert.ToInt32(parent[key]); } catch { return fallback; }
        }

        private static bool SafeBool(Dictionary<string, object> parent, string key, bool fallback)
        {
            if (parent == null || !parent.ContainsKey(key) || parent[key] == null) return fallback;
            try { return Convert.ToBoolean(parent[key]); } catch { return fallback; }
        }

        private static List<Dictionary<string, object>> SafeDictList(Dictionary<string, object> parent, string key)
        {
            List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
            if (parent == null || !parent.ContainsKey(key) || parent[key] == null) return list;
            System.Collections.IEnumerable items = parent[key] as System.Collections.IEnumerable;
            if (items == null) return list;
            foreach (object item in items)
            {
                Dictionary<string, object> d = item as Dictionary<string, object>;
                if (d != null) list.Add(d);
            }
            return list;
        }

        private static string ExtractJsonError(string rawBody, string fallback)
        {
            Dictionary<string, object> parsed = SafeParseJson(rawBody);
            string msg = SafeStr(parsed, "error", "");
            if (!string.IsNullOrEmpty(msg)) return msg;
            string code = SafeStr(parsed, "code", "");
            if (!string.IsNullOrEmpty(code)) return code;
            return fallback;
        }

        private void OnPollTick(object sender, EventArgs e)
        {
            RefreshStatus();
        }

        private void RefreshStatus()
        {
            if (Interlocked.CompareExchange(ref _refreshInFlight, 1, 0) != 0) return;
            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                try
                {
                    Dictionary<string, object> statusDict = SafeParseJson(HttpGet(_appUrl + "/api/status"));
                    Dictionary<string, object> statsDict = new Dictionary<string, object>();
                    Dictionary<string, object> agentDict = new Dictionary<string, object>();
                    Dictionary<string, object> configDict = new Dictionary<string, object>();
                    Dictionary<string, object> queueDict = new Dictionary<string, object>();
                    try { statsDict = SafeParseJson(HttpGet(_appUrl + "/api/stats")); } catch { }
                    try { agentDict = SafeParseJson(HttpGet(_appUrl + "/api/agent/status")); } catch { }
                    try { configDict = SafeParseJson(HttpGet(_appUrl + "/api/config")); } catch { }
                    try { queueDict = SafeParseJson(HttpGet(_appUrl + "/api/queue/jobs")); } catch { }

                    Dictionary<string, object> bundle = new Dictionary<string, object>();
                    bundle.Add("status", statusDict);
                    bundle.Add("stats", statsDict);
                    bundle.Add("agentRoot", agentDict);
                    bundle.Add("config", configDict);
                    bundle.Add("queue", queueDict);

                    this.BeginInvoke(new Action<Dictionary<string, object>>(UpdateDashboardUi), bundle);
                }
                catch (Exception ex)
                {
                    WebException wex = ex as WebException;
                    bool reconnecting = wex != null
                        && wex.Status == WebExceptionStatus.ConnectFailure
                        && _engineProcess != null
                        && !_engineProcess.HasExited;
                    this.BeginInvoke(new Action(delegate()
                    {
                        if (reconnecting)
                        {
                            _lblDbStatus.Text = "● Engine: Reconnecting...";
                            _lblDbStatus.ForeColor = StatusWarn;
                        }
                        else
                        {
                            _lblDbStatus.Text = "● DB: Offline";
                            _lblDbStatus.ForeColor = StatusErr;
                        }
                    }));
                }
                finally
                {
                    Interlocked.Exchange(ref _refreshInFlight, 0);
                }
            });
        }

        private void UpdateDashboardUi(Dictionary<string, object> bundle)
        {
            try
            {
                Dictionary<string, object> statusData = SafeDict(bundle, "status");
                Dictionary<string, object> statsData = SafeDict(bundle, "stats");
                Dictionary<string, object> agentRoot = SafeDict(bundle, "agentRoot");
                Dictionary<string, object> configData = SafeDict(bundle, "config");
                Dictionary<string, object> queueData = SafeDict(bundle, "queue");

                // 0. Engine, Queue Listener, and Browser health indicator
                bool listenerOk = SafeBool(statusData, "queueListenerConnected", false);
                bool browserOk = SafeBool(statusData, "browserDetected", true);
                if (_lblEngineStatus != null)
                {
                    string qText = listenerOk ? "LISTEN" : "Polling";
                    string bText = browserOk ? "Browser OK" : "No Browser";
                    _lblEngineStatus.Text = string.Format("● Port {0} | {1} | {2}", _port, qText, bText);
                    _lblEngineStatus.ForeColor = browserOk ? StatusOk : StatusWarn;
                }

                // 1. DB Status
                Dictionary<string, object> db = SafeDict(statusData, "db");
                if (db != null)
                {
                    bool ok = SafeBool(db, "ok", false);
                    int lat = SafeInt(db, "latencyMs", 0);
                    string mode = SafeStr(db, "mode", SafeStr(db, "transport", "direct"));
                    bool isRelay = mode == "https-relay";
                    string errTxt = SafeStr(db, "error", "");
                    string hintTxt = SafeStr(db, "hint", "");
                    string targetTxt = SafeStr(db, "target", "");

                    _lblDbStatus.Text = ok
                        ? string.Format(isRelay ? "● DB: Online ({0}ms · Relay)" : "● DB: Online ({0}ms)", lat)
                        : "● DB: Error";
                    _lblDbStatus.ForeColor = ok ? StatusOk : StatusErr;
                    _valDbHealth.Text = ok
                        ? string.Format(isRelay ? "{0}ms (Relay)" : "{0}ms", lat)
                        : "Offline";
                    _valDbHealth.ForeColor = ok ? StatusOk : StatusErr;

                    string tip = ok
                        ? (isRelay ? "Connected via Admin HTTPS DB Relay" : "Connected to PostgreSQL (" + targetTxt + ")")
                        : ((string.IsNullOrEmpty(targetTxt) ? "" : "[" + targetTxt + "] ") + errTxt + (string.IsNullOrEmpty(hintTxt) ? "" : " — " + hintTxt)).Trim();
                    _toolTip.SetToolTip(_lblDbStatus, tip);
                    _toolTip.SetToolTip(_valDbHealth, tip);

                    if (!ok && !string.IsNullOrEmpty(errTxt) && errTxt != _lastLoggedDbErr)
                    {
                        _lastLoggedDbErr = errTxt;
                        AppendLog("DB", "Database error" + (string.IsNullOrEmpty(targetTxt) ? "" : " [" + targetTxt + "]") + ": " + errTxt + (string.IsNullOrEmpty(hintTxt) ? "" : " — " + hintTxt), StatusErr);
                    }
                    else if (ok && !string.IsNullOrEmpty(_lastLoggedDbErr))
                    {
                        _lastLoggedDbErr = "";
                        AppendLog("DB", isRelay ? "Database connected via Admin HTTPS DB Relay." : "Database connected directly (" + lat + "ms).", StatusOk);
                    }
                }

                // 2. KPI Counts from /api/stats
                if (statsData != null)
                {
                    _valCatalog.Text = SafeInt(statsData, "totalUniqueListings", 0).ToString("N0");
                    _valOffers.Text = SafeInt(statsData, "totalOffers", 0).ToString("N0");
                    _valPricesToday.Text = SafeInt(statsData, "todayPrices", 0).ToString("N0");
                    _valRecalls.Text = SafeInt(statsData, "totalRecalls", 0).ToString("N0");
                }

                // 3. Staging Queue
                Dictionary<string, object> stg = SafeDict(statusData, "staging");
                if (stg != null)
                {
                    int total = SafeInt(stg, "totalPending", 0);
                    _valStaging.Text = total == 0 ? "Clean (0)" : string.Format("{0} pending", total);
                    _valStaging.ForeColor = total == 0 ? Color.FromArgb(52, 211, 153) : Color.FromArgb(245, 158, 11);
                }

                // 4. Seller Login indicator on Seller tab
                Dictionary<string, object> seller = SafeDict(statusData, "sellerLogin");
                if (seller != null && _lblSellerStatus != null)
                {
                    bool loggedIn = SafeBool(seller, "loggedIn", SafeBool(seller, "isLoggedIn", false));
                    int cookieCount = SafeInt(seller, "cookieCount", 0);
                    string sellerEmail = SafeStr(seller, "email", "");
                    string sourceStr = SafeStr(seller, "source", "");
                    string reason = SafeStr(seller, "reason", "");
                    bool credsSaved = SafeBool(seller, "credentialsConfigured", false);

                    _lblSellerStatus.Text = loggedIn
                        ? string.Format("Session Status: Active & Validated ({0} cookies)", cookieCount)
                        : "Session Status: Sign-in Needed" + (string.IsNullOrEmpty(reason) ? "" : " (" + reason + ")");
                    _lblSellerStatus.ForeColor = loggedIn ? StatusOk : StatusWarn;

                    if (_lblSellerLastLogin != null)
                    {
                        string acct = string.IsNullOrEmpty(sellerEmail) ? "not detected yet" : sellerEmail;
                        string src = string.IsNullOrEmpty(sourceStr) ? "none" : sourceStr;
                        _lblSellerLastLogin.Text = string.Format("Seller Account: {0} | Source: {1}", acct, src);
                    }
                    if (_lblSellerCredStatus != null)
                    {
                        _lblSellerCredStatus.Text = credsSaved
                            ? "Saved Flipkart Login: Configured & Encrypted (Ready for auto-login)"
                            : "Saved Flipkart Login: Not configured yet (Save below or on Web Console)";
                        _lblSellerCredStatus.ForeColor = credsSaved ? AccentTeal : TextSecondary;
                    }
                    if (_txtSellerEmail != null && !_sellerFieldsSynced && !_txtSellerEmail.Focused && !string.IsNullOrEmpty(sellerEmail))
                    {
                        _txtSellerEmail.Text = sellerEmail;
                        _sellerFieldsSynced = true;
                    }
                }

                // 5. Running Workers
                List<string> active = new List<string>();
                if (SafeBool(statusData, "offerRunning", false)) active.Add("Offers");
                if (SafeBool(statusData, "priceRunning", false)) active.Add("Selling Prices");
                if (SafeBool(statusData, "recallRunning", false)) active.Add("FBF Recalls");
                if (SafeBool(statusData, "activeListingsRunning", false)) active.Add("Active Listings");
                if (SafeBool(statusData, "amazonRunning", false)) active.Add("Amazon ASIN");
                if (SafeBool(statusData, "myntraRunning", false)) active.Add("Myntra");
                if (SafeBool(statusData, "reviewsRunning", false)) active.Add("Reviews");
                if (SafeBool(statusData, "pipelineRunning", false)) active.Add("Pipeline");

                if (active.Count > 0)
                {
                    _progressBar.Style = ProgressBarStyle.Marquee;
                    _lblProgress.Text = "Active workers: " + string.Join(", ", active.ToArray()) + " — syncing directly with shared PostgreSQL.";
                }
                else
                {
                    _progressBar.Style = ProgressBarStyle.Continuous;
                    _lblProgress.Text = "Worker Status: Idle (Listening for web dashboard requests & scheduled triggers)";
                }

                // 6. Agent & Auth Synchronization
                Dictionary<string, object> agent = SafeDict(agentRoot, "agent");
                Dictionary<string, object> statusUser = SafeDict(statusData, "user");
                Dictionary<string, object> agentUser = SafeDict(agent, "user");
                string resolvedVersion = SafeStr(agent, "appVersion", SafeStr(statusData, "version", _appVersion));
                if (!string.IsNullOrEmpty(resolvedVersion)) _appVersion = resolvedVersion;

                if (agent != null)
                {
                    string srvUrl = SafeStr(agent, "serverUrl", "");
                    if (!string.IsNullOrEmpty(srvUrl)) _serverUrl = srvUrl;
                    string stateStr = SafeStr(agent, "state", "signed-out");
                    string lastErr = SafeStr(agent, "lastError", "");

                    string email = agentUser != null ? SafeStr(agentUser, "email", "") : "";
                    if (string.IsNullOrEmpty(email) && statusUser != null) email = SafeStr(statusUser, "email", "");

                    bool signedInNow = stateStr != "signed-out" && (!string.IsNullOrEmpty(email) || statusUser != null);
                    _isSignedIn = signedInNow;
                    if (signedInNow)
                    {
                        _userEmail = !string.IsNullOrEmpty(email) ? email : "Signed In";
                        _lblUser.Text = _userEmail + " [" + stateStr + "]";
                        _lblUser.ForeColor = stateStr == "connected" ? StatusOk : StatusWarn;
                        _btnSignOut.Text = "Sign Out";
                    }
                    else
                    {
                        _userEmail = "";
                        if (stateStr == "signed-out" && statusUser == null)
                        {
                            _authToken = "";
                        }
                        _lblUser.Text = "Not Signed In";
                        _lblUser.ForeColor = StatusErr;
                        _btnSignOut.Text = "Sign In";
                    }

                    if (_lblUpdateStatus != null)
                    {
                        string verLabel = string.IsNullOrEmpty(_appVersion) ? "dev" : "v" + _appVersion;
                        string errSuffix = !string.IsNullOrEmpty(lastErr) ? " | Note: " + lastErr : "";
                        _lblUpdateStatus.Text = "Version: " + verLabel + " | Server: " + _serverUrl + " (" + stateStr + ")" + errSuffix;
                    }
                }
                else if (statusUser != null)
                {
                    _isSignedIn = true;
                    _userEmail = SafeStr(statusUser, "email", "Signed In");
                    _lblUser.Text = _userEmail;
                    _lblUser.ForeColor = StatusOk;
                    _btnSignOut.Text = "Sign Out";
                }

                // 6b. Server Request Queue & Inline OTP Detection
                UpdateQueueUi(queueData, agentRoot, listenerOk);

                // 7. Live Scheduler sync (without overwriting focused inputs) & initial Settings sync
                Dictionary<string, object> sched = SafeDict(agentRoot, "scheduler");
                if (sched == null) sched = SafeDict(statusData, "scheduler");
                if (sched != null)
                {
                    bool schedEnabled = SafeBool(sched, "enabled", true);
                    string offerTimeStr = SafeStr(sched, "offerTime", "09:00");
                    string priceTimeStr = SafeStr(sched, "priceTime", "11:00");
                    string schedKey = string.Format("{0}|{1}|{2}", schedEnabled ? "1" : "0", offerTimeStr, priceTimeStr);

                    if (_lblNextSchedule != null)
                    {
                        _lblNextSchedule.Text = string.Format("Configured Schedule: Offers @ {0} | Prices @ {1}",
                            offerTimeStr,
                            priceTimeStr);
                    }

                    bool editingSched = (_txtOfferTime != null && _txtOfferTime.Focused)
                        || (_txtPriceTime != null && _txtPriceTime.Focused);
                    if (schedKey != _lastSyncedSchedKey && !editingSched)
                    {
                        if (_chkSchedulerEnabled != null) _chkSchedulerEnabled.Checked = schedEnabled;
                        if (_txtOfferTime != null) _txtOfferTime.Text = offerTimeStr;
                        if (_txtPriceTime != null) _txtPriceTime.Text = priceTimeStr;
                        _lastSyncedSchedKey = schedKey;
                    }
                }

                if (configData != null && !_uiConfigSynced)
                {
                    if (_txtServerUrl != null && !_txtServerUrl.Focused)
                    {
                        string cfgSrv = SafeStr(configData, "serverUrl", _serverUrl);
                        if (!string.IsNullOrEmpty(cfgSrv)) _txtServerUrl.Text = cfgSrv;
                    }
                    if (_txtDbUrl != null && !_txtDbUrl.Focused)
                    {
                        string cfgDb = SafeStr(configData, "databaseUrl", "");
                        if (!string.IsNullOrEmpty(cfgDb)
                            && cfgDb.IndexOf("user:password@host", StringComparison.OrdinalIgnoreCase) < 0
                            && cfgDb.IndexOf("db_host", StringComparison.OrdinalIgnoreCase) < 0)
                        {
                            _txtDbUrl.Text = cfgDb;
                        }
                    }
                    if (_numWorkers != null)
                    {
                        int pw = SafeInt(configData, "priceWorkers", 3);
                        if (pw >= _numWorkers.Minimum && pw <= _numWorkers.Maximum) _numWorkers.Value = pw;
                    }
                    if (_numBatchSize != null)
                    {
                        int pb = SafeInt(configData, "priceBatchSize", 60);
                        if (pb >= _numBatchSize.Minimum && pb <= _numBatchSize.Maximum) _numBatchSize.Value = pb;
                    }
                    _uiConfigSynced = true;
                }
            }
            catch { }
        }

        private void UpdateQueueUi(Dictionary<string, object> queueData, Dictionary<string, object> agentRoot, bool listenerOk)
        {
            List<Dictionary<string, object>> jobs = SafeDictList(queueData, "jobs");
            Dictionary<string, object> summary = SafeDict(queueData, "summary");

            if (_lblQueueSummary != null)
            {
                if (summary != null)
                {
                    int qRun = SafeInt(summary, "running", 0);
                    int qWait = SafeInt(summary, "queued", 0);
                    int qOtp = SafeInt(summary, "awaitingOtp", 0);
                    int qDone = SafeInt(summary, "completedToday", 0);
                    int qFail = SafeInt(summary, "failedToday", 0);
                    bool qListen = SafeBool(summary, "listenerConnected", listenerOk);
                    string mode = qListen ? "LISTEN active" : "Polling";
                    _lblQueueSummary.Text = string.Format(
                        "{0} | {1} running · {2} queued · {3} awaiting OTP · {4} done · {5} failed",
                        mode, qRun, qWait, qOtp, qDone, qFail);
                }
                else
                {
                    _lblQueueSummary.Text = "Waiting for PostgreSQL job queue snapshot...";
                }
            }

            Dictionary<string, object> firstOtpJob = null;
            if (_lvQueue != null)
            {
                string prevTagKey = _lvQueue.SelectedItems.Count > 0 ? Convert.ToString(_lvQueue.SelectedItems[0].Tag) : "";
                string prevPrefix = "";
                if (!string.IsNullOrEmpty(prevTagKey))
                {
                    string[] pParts = prevTagKey.Split('|');
                    if (pParts.Length >= 2) prevPrefix = pParts[0] + "|" + pParts[1] + "|";
                }

                _lvQueue.BeginUpdate();
                _lvQueue.Items.Clear();

                foreach (Dictionary<string, object> job in jobs)
                {
                    string key = SafeStr(job, "key", "");
                    int idVal = SafeInt(job, "id", 0);
                    string label = SafeStr(job, "label", key);
                    string status = SafeStr(job, "status", "unknown");
                    int proc = SafeInt(job, "processed", 0);
                    int tot = SafeInt(job, "total", 0);
                    string trig = SafeStr(job, "triggeredBy", "server");
                    bool thisDev = SafeBool(job, "thisDevice", false);
                    string devId = SafeStr(job, "claimedByDevice", "");
                    string err = SafeStr(job, "errorMessage", "");
                    bool waitOtp = SafeBool(job, "waitingOtp", false) || status == "awaiting_otp";

                    if (waitOtp && firstOtpJob == null) firstOtpJob = job;

                    string progressTxt = tot > 0
                        ? string.Format("{0}/{1} ({2}%)", proc, tot, Math.Min(100, (int)Math.Round(proc * 100.0 / tot)))
                        : (proc > 0 ? string.Format("{0} done", proc) : "--");
                    string execTxt = thisDev ? "This PC" : (string.IsNullOrEmpty(devId) ? "Unclaimed" : devId);
                    string tsRaw = SafeStr(job, "finishedAt", SafeStr(job, "claimedAt", SafeStr(job, "startedAt", "")));
                    string tsShort = "--";
                    DateTime parsedDt;
                    if (!string.IsNullOrEmpty(tsRaw) && DateTime.TryParse(tsRaw, out parsedDt))
                    {
                        tsShort = parsedDt.ToLocalTime().ToString("HH:mm:ss");
                    }

                    ListViewItem lvi = new ListViewItem("#" + idVal);
                    lvi.SubItems.Add(label);
                    lvi.SubItems.Add(status);
                    lvi.SubItems.Add(progressTxt);
                    lvi.SubItems.Add(trig);
                    lvi.SubItems.Add(execTxt);
                    lvi.SubItems.Add(tsShort);
                    lvi.SubItems.Add(string.IsNullOrEmpty(err) ? (waitOtp ? "Waiting for Seller OTP" : "") : err);
                    lvi.Tag = string.Format("{0}|{1}|{2}|{3}", key, idVal, waitOtp ? "1" : "0", label);

                    if (waitOtp) lvi.ForeColor = StatusWarn;
                    else if (status == "running" || status == "pending" || status == "queued") lvi.ForeColor = AccentTeal;
                    else if (status == "failed" || status == "error" || status == "cancelled") lvi.ForeColor = StatusErr;
                    else if (status == "partial") lvi.ForeColor = StatusWarn;
                    else if (status == "success" || status == "completed") lvi.ForeColor = StatusOk;
                    else lvi.ForeColor = TextSecondary;

                    string itemPrefix = key + "|" + idVal + "|";
                    if (!string.IsNullOrEmpty(prevPrefix) && itemPrefix == prevPrefix)
                    {
                        lvi.Selected = true;
                    }
                    _lvQueue.Items.Add(lvi);
                }
                _lvQueue.EndUpdate();
            }

            if (_pnlOtpBanner != null && _lblOtpBanner != null)
            {
                if (firstOtpJob != null)
                {
                    string otpJobKey = SafeStr(firstOtpJob, "key", "");
                    int otpJobId = SafeInt(firstOtpJob, "id", 0);
                    string otpLabel = SafeStr(firstOtpJob, "label", otpJobKey);
                    _otpKind = otpJobKey;
                    _otpTarget = otpJobId.ToString();
                    _lblOtpBanner.Text = string.Format("OTP Verification Waiting: {0} #{1} needs a Seller Hub OTP code.", otpLabel, otpJobId);
                    if (!_pnlOtpBanner.Visible)
                    {
                        _pnlOtpBanner.Visible = true;
                        if (_activePage == _tabDashboard && _txtOtpCode != null && !_txtOtpCode.Focused)
                        {
                            _txtOtpCode.Focus();
                        }
                    }
                }
                else
                {
                    List<Dictionary<string, object>> pendingMp = SafeDictList(agentRoot, "otpPending");
                    if (pendingMp.Count > 0)
                    {
                        string mp = SafeStr(pendingMp[0], "marketplace", "flipkart");
                        _otpKind = "session";
                        _otpTarget = mp;
                        _lblOtpBanner.Text = string.Format("OTP Verification Waiting: {0} marketplace sign-in needs an OTP code.", mp);
                        _pnlOtpBanner.Visible = true;
                    }
                    else
                    {
                        _otpKind = "";
                        _otpTarget = "";
                        _pnlOtpBanner.Visible = false;
                    }
                }
            }
        }

        private void SubmitOtpForTarget(string kind, string target, string code)
        {
            string cleanCode = code != null ? code.Trim() : "";
            if (string.IsNullOrEmpty(cleanCode) || cleanCode.Length < 4)
            {
                MessageBox.Show("Please enter the 4-8 digit OTP code.", "Invalid OTP", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            string endpoint;
            string payloadJson;
            JavaScriptSerializer js = new JavaScriptSerializer();
            Dictionary<string, object> p = new Dictionary<string, object>();

            if (kind == "session")
            {
                endpoint = "sessions/" + (string.IsNullOrEmpty(target) ? "flipkart" : target) + "/otp";
                p.Add("code", cleanCode);
            }
            else if (kind == "activeListings")
            {
                int aid = 0;
                int.TryParse(target, out aid);
                endpoint = "active-listings/otp";
                p.Add("jobId", aid);
                p.Add("code", cleanCode);
            }
            else
            {
                int rid = 0;
                int.TryParse(target, out rid);
                endpoint = "recalls/otp";
                p.Add("jobId", rid);
                p.Add("code", cleanCode);
            }
            payloadJson = js.Serialize(p);
            if (_txtOtpCode != null) _txtOtpCode.Text = "";
            TriggerApi(endpoint, payloadJson);
        }

        private void BtnSubmitOtp_Click(object sender, EventArgs e)
        {
            if (string.IsNullOrEmpty(_otpKind))
            {
                MessageBox.Show("No worker job or login is currently awaiting an OTP.", "No Pending OTP", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            SubmitOtpForTarget(_otpKind, _otpTarget, _txtOtpCode != null ? _txtOtpCode.Text : "");
        }

        private void BtnQueuePoll_Click(object sender, EventArgs e)
        {
            TriggerApi("queue/poll", "{}");
        }

        private void BtnQueueSubmitOtp_Click(object sender, EventArgs e)
        {
            string kind = _otpKind;
            string target = _otpTarget;
            string label = "Pending Job";

            if (_lvQueue != null && _lvQueue.SelectedItems.Count > 0)
            {
                string rawTag = Convert.ToString(_lvQueue.SelectedItems[0].Tag);
                string[] parts = rawTag.Split('|');
                if (parts.Length >= 4 && parts[2] == "1")
                {
                    kind = parts[0];
                    target = parts[1];
                    label = parts[3] + " #" + parts[1];
                }
            }

            if (string.IsNullOrEmpty(kind))
            {
                MessageBox.Show("No active queue job or login is awaiting an OTP.", "No Pending OTP", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            Form dlg = new Form();
            dlg.Text = "Submit Seller OTP — " + label;
            dlg.Size = new Size(360, 175);
            dlg.StartPosition = FormStartPosition.CenterParent;
            dlg.FormBorderStyle = FormBorderStyle.FixedDialog;
            dlg.MaximizeBox = false;
            dlg.MinimizeBox = false;
            dlg.BackColor = BgBase;
            dlg.ForeColor = TextPrimary;

            Label lbl = new Label() { Text = "Enter Seller Hub OTP code:", Location = new Point(20, 16), AutoSize = true, ForeColor = TextSecondary };
            TextBox tb = CreateInputBox("", 300, new Point(20, 42));
            tb.MaxLength = 10;
            tb.Font = new Font("Consolas", 12F, FontStyle.Bold);

            Button okBtn = CreateButton("Submit OTP", AccentTealBtn, 300);
            okBtn.Location = new Point(20, 84);
            dlg.AcceptButton = okBtn;
            okBtn.Click += new EventHandler(delegate(object s, EventArgs ev)
            {
                string code = tb.Text.Trim();
                if (string.IsNullOrEmpty(code) || code.Length < 4)
                {
                    MessageBox.Show("Enter the 4-8 digit OTP code.", "Invalid OTP", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                dlg.Close();
                SubmitOtpForTarget(kind, target, code);
            });

            dlg.Controls.AddRange(new Control[] { lbl, tb, okBtn });
            dlg.ShowDialog(this);
        }

        private void BtnQueueCancel_Click(object sender, EventArgs e)
        {
            if (_lvQueue == null || _lvQueue.SelectedItems.Count == 0)
            {
                MessageBox.Show("Select a queued or running job in the table first.", "No Job Selected", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            string rawTag = Convert.ToString(_lvQueue.SelectedItems[0].Tag);
            string[] parts = rawTag.Split('|');
            if (parts.Length < 2) return;
            TriggerApi("queue/jobs/" + parts[0] + "/" + parts[1] + "/cancel", "{}");
        }

        private void BtnStartAmazon_Click(object sender, EventArgs e)
        {
            string raw = _txtAmazonAsins != null ? _txtAmazonAsins.Text.Trim() : "";
            if (string.IsNullOrEmpty(raw))
            {
                MessageBox.Show("Enter at least one 10-character Amazon ASIN (e.g. B08N5WRWNW).", "ASINs Required", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload.Add("rawText", raw);
            payload.Add("mode", _cmbAmazonMode != null && _cmbAmazonMode.SelectedItem != null ? Convert.ToString(_cmbAmazonMode.SelectedItem) : "fast");
            payload.Add("workers", _numAmazonWorkers != null ? (int)_numAmazonWorkers.Value : 3);
            JavaScriptSerializer js = new JavaScriptSerializer();
            TriggerApi("amazon/start", js.Serialize(payload));
        }

        private void BtnStartMyntra_Click(object sender, EventArgs e)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            string u = _txtMyntraUrl != null ? _txtMyntraUrl.Text.Trim() : "";
            if (!string.IsNullOrEmpty(u)) payload.Add("startUrl", u);
            payload.Add("maxPages", _numMyntraPages != null ? (int)_numMyntraPages.Value : 5);
            JavaScriptSerializer js = new JavaScriptSerializer();
            TriggerApi("myntra/start", js.Serialize(payload));
        }

        private void BtnStartReviews_Click(object sender, EventArgs e)
        {
            string raw = _txtReviewsIds != null ? _txtReviewsIds.Text.Trim() : "";
            if (string.IsNullOrEmpty(raw))
            {
                MessageBox.Show("Enter one or more FSNs, ASINs, or product URLs.", "Product IDs Required", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            string[] tokens = raw.Split(new char[] { ',', '\r', '\n', ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload.Add("marketplace", _cmbReviewsMp != null && _cmbReviewsMp.SelectedItem != null ? Convert.ToString(_cmbReviewsMp.SelectedItem) : "flipkart");
            payload.Add("identifiers", tokens);
            payload.Add("lookbackDays", _numReviewsDays != null ? (int)_numReviewsDays.Value : 90);
            JavaScriptSerializer js = new JavaScriptSerializer();
            TriggerApi("reviews/start", js.Serialize(payload));
        }

        private void TriggerApi(string endpoint)
        {
            TriggerApi(endpoint, "{}");
        }

        private void TriggerApi(string endpoint, string jsonBody)
        {
            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                try
                {
                    string url = _appUrl + "/api/" + endpoint;
                    string res = HttpPost(url, string.IsNullOrEmpty(jsonBody) ? "{}" : jsonBody);
                    Dictionary<string, object> parsed = SafeParseJson(res);
                    string msg = SafeStr(parsed, "message", "Triggered " + endpoint + " successfully.");
                    AppendLog("ACTION", msg, Color.FromArgb(56, 189, 248));
                    RefreshStatus();
                }
                catch (HttpStatusException hex)
                {
                    if (hex.StatusCode == 401)
                    {
                        AppendLog("AUTH", "Sign in required before running " + endpoint + ".", Color.FromArgb(251, 191, 36));
                        this.BeginInvoke(new Action(delegate() { ShowLoginDialog(); }));
                    }
                    else
                    {
                        string errMsg = ExtractJsonError(hex.ResponseBody, hex.Message);
                        AppendLog("WARNING", endpoint + " rejected (HTTP " + hex.StatusCode + "): " + errMsg, Color.FromArgb(248, 113, 113));
                    }
                }
                catch (Exception ex)
                {
                    AppendLog("WARNING", "Action failed (" + endpoint + "): " + ex.Message, Color.FromArgb(251, 191, 36));
                }
            });
        }

        private void StopActiveWorkers()
        {
            string[] endpoints = new string[] {
                "prices/stop", "offers/stop", "recalls/stop",
                "active-listings/stop", "amazon/stop", "myntra/stop", "reviews/stop"
            };
            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                int stopped = 0;
                foreach (string ep in endpoints)
                {
                    try
                    {
                        HttpPost(_appUrl + "/api/" + ep, "{}");
                        stopped++;
                    }
                    catch (HttpStatusException hex)
                    {
                        if (hex.StatusCode == 401)
                        {
                            AppendLog("AUTH", "Sign in required before stopping workers.", Color.FromArgb(251, 191, 36));
                            this.BeginInvoke(new Action(delegate() { ShowLoginDialog(); }));
                            return;
                        }
                    }
                    catch { }
                }
                AppendLog("ACTION", "Sent stop signal to active workers (" + stopped + " endpoints acknowledged).", Color.FromArgb(251, 191, 36));
                RefreshStatus();
            });
        }

        private string HttpGet(string url)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Timeout = 30000;
            if (!string.IsNullOrEmpty(_authToken))
            {
                req.Headers["Authorization"] = "Bearer " + _authToken;
            }
            try
            {
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    return reader.ReadToEnd();
                }
            }
            catch (WebException wex)
            {
                HttpWebResponse errResp = wex.Response as HttpWebResponse;
                if (errResp != null)
                {
                    string errBody = "";
                    using (StreamReader errReader = new StreamReader(errResp.GetResponseStream(), Encoding.UTF8))
                    {
                        errBody = errReader.ReadToEnd();
                    }
                    throw new HttpStatusException((int)errResp.StatusCode, errBody, "HTTP " + (int)errResp.StatusCode);
                }
                throw;
            }
        }

        private string HttpPost(string url, string jsonBody)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "POST";
            req.ContentType = "application/json";
            req.Timeout = 35000;
            if (!string.IsNullOrEmpty(_authToken))
            {
                req.Headers["Authorization"] = "Bearer " + _authToken;
            }
            byte[] bytes = Encoding.UTF8.GetBytes(jsonBody);
            req.ContentLength = bytes.Length;
            using (Stream os = req.GetRequestStream())
            {
                os.Write(bytes, 0, bytes.Length);
            }
            try
            {
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    return reader.ReadToEnd();
                }
            }
            catch (WebException wex)
            {
                HttpWebResponse errResp = wex.Response as HttpWebResponse;
                if (errResp != null)
                {
                    string errBody = "";
                    using (StreamReader errReader = new StreamReader(errResp.GetResponseStream(), Encoding.UTF8))
                    {
                        errBody = errReader.ReadToEnd();
                    }
                    throw new HttpStatusException((int)errResp.StatusCode, errBody, "HTTP " + (int)errResp.StatusCode);
                }
                throw;
            }
        }

        // =========================================================================
        // User Authentication & Local Token
        // =========================================================================

        private void LoadLocalToken()
        {
            string tokenPath = Path.Combine(ResolveAppDataDir(), "auth-token.json");
            if (File.Exists(tokenPath))
            {
                try
                {
                    string raw = File.ReadAllText(tokenPath, Encoding.UTF8);
                    Dictionary<string, object> data = SafeParseJson(raw);
                    string token = SafeStr(data, "token", "");
                    Dictionary<string, object> userObj = SafeDict(data, "user");
                    string email = userObj != null ? SafeStr(userObj, "email", "") : SafeStr(data, "email", "");
                    if (!string.IsNullOrEmpty(token))
                    {
                        _authToken = token;
                        _isSignedIn = true;
                        _userEmail = !string.IsNullOrEmpty(email) ? email : "Signed In";
                        _lblUser.Text = _userEmail;
                        _btnSignOut.Text = "Sign Out";
                    }
                }
                catch { }
            }
        }

        private void BtnSignOut_Click(object sender, EventArgs e)
        {
            if (_isSignedIn || !string.IsNullOrEmpty(_authToken))
            {
                ThreadPool.QueueUserWorkItem(delegate(object state)
                {
                    try { HttpPost(_appUrl + "/api/auth/logout", "{}"); } catch { }
                    this.BeginInvoke(new Action(delegate()
                    {
                        _authToken = "";
                        _userEmail = "";
                        _isSignedIn = false;
                        string tokenPath = Path.Combine(ResolveAppDataDir(), "auth-token.json");
                        try { if (File.Exists(tokenPath)) File.Delete(tokenPath); } catch { }
                        _lblUser.Text = "Not Signed In";
                        _lblUser.ForeColor = StatusErr;
                        _btnSignOut.Text = "Sign In";
                        AppendLog("AUTH", "Signed out successfully.", StatusWarn);
                        RefreshStatus();
                    }));
                });
            }
            else
            {
                ShowLoginDialog();
            }
        }

        private void ShowLoginDialog()
        {
            Form dlg = new Form();
            dlg.Text = "Sign In with Web Dashboard Credentials";
            dlg.Size = new Size(440, 290);
            dlg.StartPosition = FormStartPosition.CenterParent;
            dlg.FormBorderStyle = FormBorderStyle.FixedDialog;
            dlg.MaximizeBox = false;
            dlg.MinimizeBox = false;
            dlg.BackColor = BgBase;
            dlg.ForeColor = TextPrimary;

            Label lblSrvInfo = new Label() { Text = "Server: " + _serverUrl, Location = new Point(25, 14), AutoSize = true, ForeColor = AccentTeal };

            Label lblE = new Label() { Text = "Dashboard Email:", Location = new Point(25, 42), AutoSize = true, ForeColor = TextSecondary };
            TextBox txtE = CreateInputBox(_userEmail, 370, new Point(25, 64));

            Label lblP = new Label() { Text = "Password:", Location = new Point(25, 102), AutoSize = true, ForeColor = TextSecondary };
            TextBox txtP = CreateInputBox("", 370, new Point(25, 124));
            txtP.PasswordChar = '*';

            Button btnSubmit = CreateButton("Sign In", AccentTealBtn, 370);
            btnSubmit.Location = new Point(25, 174);
            btnSubmit.Height = 38;
            dlg.AcceptButton = btnSubmit;

            btnSubmit.Click += new EventHandler(delegate(object s, EventArgs e)
            {
                string emailVal = txtE.Text.Trim();
                string passVal = txtP.Text;
                if (string.IsNullOrEmpty(emailVal) || string.IsNullOrEmpty(passVal))
                {
                    MessageBox.Show("Please enter both your web dashboard email and password.", "Missing Credentials", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }

                btnSubmit.Enabled = false;
                btnSubmit.Text = "Signing in...";

                ThreadPool.QueueUserWorkItem(delegate(object state)
                {
                    try
                    {
                        Dictionary<string, object> payload = new Dictionary<string, object>();
                        payload.Add("email", emailVal);
                        payload.Add("password", passVal);
                        JavaScriptSerializer js = new JavaScriptSerializer();
                        string res = HttpPost(_appUrl + "/api/auth/login", js.Serialize(payload));
                        Dictionary<string, object> dict = SafeParseJson(res);
                        bool ok = SafeBool(dict, "success", false);
                        if (ok || dict.ContainsKey("token"))
                        {
                            Dictionary<string, object> userDict = SafeDict(dict, "user");
                            string signedEmail = userDict != null ? SafeStr(userDict, "email", emailVal) : emailVal;
                            string token = SafeStr(dict, "token", "");
                            this.BeginInvoke(new Action(delegate()
                            {
                                _authToken = token;
                                _userEmail = signedEmail;
                                _isSignedIn = true;
                                _lastLoggedDbErr = "";
                                _lblUser.Text = _userEmail;
                                _lblUser.ForeColor = StatusOk;
                                _btnSignOut.Text = "Sign Out";
                                AppendLog("AUTH", "Successfully signed in as " + _userEmail + " via " + _serverUrl, StatusOk);
                                RefreshStatus();
                                ThreadPool.QueueUserWorkItem(delegate(object wState)
                                {
                                    Thread.Sleep(2500);
                                    try { this.BeginInvoke(new Action(RefreshStatus)); } catch { }
                                });
                                dlg.Close();
                            }));
                        }
                        else
                        {
                            string errMsg = SafeStr(dict, "error", "Authentication failed. Please verify credentials.");
                            this.BeginInvoke(new Action(delegate()
                            {
                                btnSubmit.Enabled = true;
                                btnSubmit.Text = "Sign In";
                                MessageBox.Show(errMsg, "Login Failed", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                            }));
                        }
                    }
                    catch (HttpStatusException hex)
                    {
                        string errMsg = ExtractJsonError(hex.ResponseBody, "Authentication failed (HTTP " + hex.StatusCode + ").");
                        this.BeginInvoke(new Action(delegate()
                        {
                            btnSubmit.Enabled = true;
                            btnSubmit.Text = "Sign In";
                            AppendLog("AUTH", "Sign-in failed (HTTP " + hex.StatusCode + "): " + errMsg, Color.FromArgb(248, 113, 113));
                            MessageBox.Show(errMsg, "Login Failed", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        }));
                    }
                    catch (Exception ex)
                    {
                        this.BeginInvoke(new Action(delegate()
                        {
                            btnSubmit.Enabled = true;
                            btnSubmit.Text = "Sign In";
                            AppendLog("AUTH", "Sign-in error: " + ex.Message, Color.FromArgb(248, 113, 113));
                            MessageBox.Show("Login error: " + ex.Message, "Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
                        }));
                    }
                });
            });

            dlg.Controls.AddRange(new Control[] { lblSrvInfo, lblE, txtE, lblP, txtP, btnSubmit });
            dlg.ShowDialog(this);
        }

        // =========================================================================
        // Settings & Scheduler Handlers
        // =========================================================================

        private void BtnSaveSchedule_Click(object sender, EventArgs e)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload.Add("enabled", _chkSchedulerEnabled.Checked);
            payload.Add("offerTime", _txtOfferTime.Text.Trim());
            payload.Add("priceTime", _txtPriceTime.Text.Trim());
            JavaScriptSerializer js = new JavaScriptSerializer();
            string body = js.Serialize(payload);

            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                try
                {
                    HttpPost(_appUrl + "/api/scheduler", body);
                    this.BeginInvoke(new Action(delegate()
                    {
                        _lblNextSchedule.Text = string.Format("Configured Schedule: Offers @ {0} | Prices @ {1}", _txtOfferTime.Text.Trim(), _txtPriceTime.Text.Trim());
                        AppendLog("CONFIG", string.Format("Saved daily schedule: Offers @ {0}, Prices @ {1}", _txtOfferTime.Text.Trim(), _txtPriceTime.Text.Trim()), Color.Cyan);
                        RefreshStatus();
                        MessageBox.Show("Schedule updated successfully!", "Saved", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }));
                }
                catch (HttpStatusException hex)
                {
                    string errMsg = ExtractJsonError(hex.ResponseBody, hex.Message);
                    this.BeginInvoke(new Action(delegate()
                    {
                        if (hex.StatusCode == 401) ShowLoginDialog();
                        else MessageBox.Show("Could not save schedule: " + errMsg, "Schedule Error", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }));
                }
                catch (Exception ex)
                {
                    this.BeginInvoke(new Action(delegate()
                    {
                        MessageBox.Show("Could not save schedule: " + ex.Message, "Schedule Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }));
                }
            });
        }

        private void BtnSaveSellerCreds_Click(object sender, EventArgs e)
        {
            string emailVal = _txtSellerEmail != null ? _txtSellerEmail.Text.Trim() : "";
            string passVal = _txtSellerPassword != null ? _txtSellerPassword.Text : "";
            if (string.IsNullOrEmpty(emailVal) || string.IsNullOrEmpty(passVal))
            {
                MessageBox.Show("Enter both your Flipkart Seller email/phone and password.", "Credentials Required", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload.Add("email", emailVal);
            payload.Add("password", passVal);
            JavaScriptSerializer js = new JavaScriptSerializer();
            string body = js.Serialize(payload);

            _btnSaveSellerCreds.Enabled = false;
            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                try
                {
                    HttpPost(_appUrl + "/api/sessions/flipkart/credentials", body);
                    this.BeginInvoke(new Action(delegate()
                    {
                        _btnSaveSellerCreds.Enabled = true;
                        if (_txtSellerPassword != null) _txtSellerPassword.Text = "";
                        AppendLog("SESSION", "Saved encrypted Flipkart Seller credentials cleanly (DPAPI).", StatusOk);
                        RefreshStatus();
                        MessageBox.Show("Flipkart Seller credentials saved and encrypted cleanly for long-term use.", "Credentials Saved", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }));
                }
                catch (HttpStatusException hex)
                {
                    string errMsg = ExtractJsonError(hex.ResponseBody, hex.Message);
                    this.BeginInvoke(new Action(delegate()
                    {
                        _btnSaveSellerCreds.Enabled = true;
                        if (hex.StatusCode == 401) ShowLoginDialog();
                        else MessageBox.Show("Could not save credentials: " + errMsg, "Save Failed", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }));
                }
                catch (Exception ex)
                {
                    this.BeginInvoke(new Action(delegate()
                    {
                        _btnSaveSellerCreds.Enabled = true;
                        MessageBox.Show("Could not save credentials: " + ex.Message, "Save Failed", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }));
                }
            });
        }

        private void BtnSaveSettings_Click(object sender, EventArgs e)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            if (_txtServerUrl != null && !string.IsNullOrEmpty(_txtServerUrl.Text.Trim()))
            {
                payload.Add("serverUrl", _txtServerUrl.Text.Trim());
            }
            string dbVal = _txtDbUrl != null ? _txtDbUrl.Text.Trim() : "";
            if (dbVal.IndexOf("user:password@host", StringComparison.OrdinalIgnoreCase) >= 0) dbVal = "";
            payload.Add("databaseUrl", dbVal);
            payload.Add("priceWorkers", (int)_numWorkers.Value);
            payload.Add("priceBatchSize", (int)_numBatchSize.Value);

            JavaScriptSerializer js = new JavaScriptSerializer();
            string body = js.Serialize(payload);

            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                try
                {
                    HttpPost(_appUrl + "/api/config", body);
                    this.BeginInvoke(new Action(delegate()
                    {
                        _uiConfigSynced = false;
                        AppendLog("CONFIG", "Settings saved to engine (Workers: " + _numWorkers.Value + ", Batch size: " + _numBatchSize.Value + ")", Color.Cyan);
                        RefreshStatus();
                        MessageBox.Show("Configuration saved successfully!", "Saved", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }));
                }
                catch (HttpStatusException hex)
                {
                    string errMsg = ExtractJsonError(hex.ResponseBody, hex.Message);
                    this.BeginInvoke(new Action(delegate()
                    {
                        if (hex.StatusCode == 401) ShowLoginDialog();
                        else MessageBox.Show("Could not save configuration: " + errMsg, "Configuration Error", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }));
                }
                catch (Exception ex)
                {
                    this.BeginInvoke(new Action(delegate()
                    {
                        MessageBox.Show("Could not save configuration: " + ex.Message, "Configuration Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }));
                }
            });
        }

        private void BtnTestDb_Click(object sender, EventArgs e)
        {
            string dbVal = _txtDbUrl != null ? _txtDbUrl.Text.Trim() : "";
            if (dbVal.IndexOf("user:password@host", StringComparison.OrdinalIgnoreCase) >= 0) dbVal = "";

            Dictionary<string, object> payload = new Dictionary<string, object>();
            if (!string.IsNullOrEmpty(dbVal)) payload.Add("databaseUrl", dbVal);
            JavaScriptSerializer js = new JavaScriptSerializer();
            string body = js.Serialize(payload);

            AppendLog("DB", "Testing PostgreSQL connection...", Color.Yellow);
            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                try
                {
                    string res = HttpPost(_appUrl + "/api/db/test", body);
                    Dictionary<string, object> parsed = SafeParseJson(res);
                    bool ok = SafeBool(parsed, "ok", false);
                    int lat = SafeInt(parsed, "latencyMs", 0);
                    string err = SafeStr(parsed, "error", "Connection failed");
                    string hint = SafeStr(parsed, "hint", "");
                    this.BeginInvoke(new Action(delegate()
                    {
                        RefreshStatus();
                        if (ok)
                        {
                            AppendLog("DB", string.Format("PostgreSQL connection verified ({0}ms).", lat), Color.FromArgb(52, 211, 153));
                            MessageBox.Show(string.Format("PostgreSQL connection verified online ({0}ms)!", lat), "Database OK", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        }
                        else
                        {
                            string details = string.IsNullOrEmpty(hint) ? err : (err + "\n\n" + hint);
                            AppendLog("DB", "PostgreSQL check failed: " + err, Color.FromArgb(248, 113, 113));
                            MessageBox.Show(details, "Database Connection Failed", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        }
                    }));
                }
                catch (Exception ex)
                {
                    this.BeginInvoke(new Action(delegate()
                    {
                        AppendLog("DB", "PostgreSQL test error: " + ex.Message, Color.FromArgb(248, 113, 113));
                        MessageBox.Show("PostgreSQL test failed: " + ex.Message, "Database Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }));
                }
            });
        }

        private void BtnCheckUpdates_Click(object sender, EventArgs e)
        {
            CheckForUpdatesAsync(true);
        }

        private void CheckForUpdatesAsync(bool userInitiated)
        {
            ThreadPool.QueueUserWorkItem(delegate {
                try
                {
                    if (userInitiated) AppendLog("UPDATER", "Checking GitHub Releases for updates...", Color.Cyan);
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(_appUrl + "/api/updater/check");
                    req.Timeout = 12000;
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream()))
                    {
                        string json = sr.ReadToEnd();
                        JavaScriptSerializer js = new JavaScriptSerializer();
                        Dictionary<string, object> res = js.Deserialize<Dictionary<string, object>>(json);
                        bool hasUpdate = res.ContainsKey("hasUpdate") && Convert.ToBoolean(res["hasUpdate"]);
                        string curVer = res.ContainsKey("currentVersion") ? Convert.ToString(res["currentVersion"]) : "1.0.0";
                        string relTag = res.ContainsKey("releaseTag") ? Convert.ToString(res["releaseTag"]) : "";
                        string relName = res.ContainsKey("releaseName") ? Convert.ToString(res["releaseName"]) : relTag;
                        string downloadUrl = res.ContainsKey("downloadUrl") ? Convert.ToString(res["downloadUrl"]) : "";
                        string checksumUrl = res.ContainsKey("checksumUrl") && res["checksumUrl"] != null ? Convert.ToString(res["checksumUrl"]) : "";
                        string assetName = res.ContainsKey("assetName") && res["assetName"] != null ? Convert.ToString(res["assetName"]) : "";
                        string expectedSha256 = res.ContainsKey("assetDigest") && res["assetDigest"] != null
                            ? Convert.ToString(res["assetDigest"])
                            : (res.ContainsKey("expectedSha256") && res["expectedSha256"] != null ? Convert.ToString(res["expectedSha256"]) : "");

                        this.BeginInvoke(new Action(delegate {
                            if (hasUpdate && !string.IsNullOrEmpty(downloadUrl))
                            {
                                AppendLog("UPDATER", "New update available: " + relName + " (" + relTag + ")", Color.LimeGreen);
                                if (_lblUpdateStatus != null)
                                    _lblUpdateStatus.Text = "Update available: " + relName + "! Click 'Check for Updates' to install.";

                                DialogResult dr = MessageBox.Show(
                                    "A new version of Flipkart Scraper Desktop Worker is available!\n\n" +
                                    "New Version: " + relTag + " (" + relName + ")\n" +
                                    "Current Version: v" + curVer + "\n\n" +
                                    "Would you like to download and install this update now?\n" +
                                    "(The app will automatically restart to apply the update)",
                                    "Update Available",
                                    MessageBoxButtons.YesNo,
                                    MessageBoxIcon.Information);

                                if (dr == DialogResult.Yes)
                                {
                                    ApplyUpdateAsync(downloadUrl, checksumUrl, assetName, expectedSha256);
                                }
                            }
                            else
                            {
                                if (_lblUpdateStatus != null)
                                    _lblUpdateStatus.Text = "Version: v" + curVer + " (Running latest release)";
                                if (userInitiated)
                                {
                                    AppendLog("UPDATER", "Desktop Worker is up to date (v" + curVer + ").", Color.Gray);
                                    MessageBox.Show("Desktop Worker is running the latest version (v" + curVer + ").", "Up to Date", MessageBoxButtons.OK, MessageBoxIcon.Information);
                                }
                            }
                        }));
                    }
                }
                catch (Exception ex)
                {
                    if (userInitiated)
                    {
                        this.BeginInvoke(new Action(delegate {
                            AppendLog("UPDATER", "Update check failed: " + ex.Message, Color.Salmon);
                            MessageBox.Show("Could not check for updates: " + ex.Message, "Update Error", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        }));
                    }
                }
            });
        }

        private void ApplyUpdateAsync(string downloadUrl, string checksumUrl, string assetName, string expectedSha256)
        {
            ThreadPool.QueueUserWorkItem(delegate {
                try
                {
                    this.BeginInvoke(new Action(delegate {
                        AppendLog("UPDATER", "Downloading update package from GitHub Releases...", Color.Cyan);
                    }));

                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(_appUrl + "/api/updater/apply");
                    req.Method = "POST";
                    req.ContentType = "application/json";
                    req.Timeout = 240000; // 4 min
                    if (!string.IsNullOrEmpty(_authToken))
                    {
                        req.Headers["Authorization"] = "Bearer " + _authToken;
                    }
                    Dictionary<string, object> upPayload = new Dictionary<string, object>();
                    upPayload.Add("downloadUrl", downloadUrl);
                    if (!string.IsNullOrEmpty(checksumUrl)) upPayload.Add("checksumUrl", checksumUrl);
                    if (!string.IsNullOrEmpty(assetName)) upPayload.Add("assetName", assetName);
                    if (!string.IsNullOrEmpty(expectedSha256)) upPayload.Add("expectedSha256", expectedSha256);
                    JavaScriptSerializer upJs = new JavaScriptSerializer();
                    byte[] data = Encoding.UTF8.GetBytes(upJs.Serialize(upPayload));
                    req.ContentLength = data.Length;
                    using (Stream st = req.GetRequestStream()) { st.Write(data, 0, data.Length); }

                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream()))
                    {
                        string resJson = sr.ReadToEnd();
                        Dictionary<string, object> resDict = SafeParseJson(resJson);
                        bool appliedOk = SafeBool(resDict, "success", true);
                        string errMsg = SafeStr(resDict, "error", "Update failed.");
                        this.BeginInvoke(new Action(delegate {
                            if (appliedOk)
                            {
                                AppendLog("UPDATER", "Update downloaded successfully. Restarting application...", Color.LimeGreen);
                                if (_lblUpdateStatus != null) _lblUpdateStatus.Text = "Update downloaded! Closing for restart...";
                                Application.DoEvents();
                                ExitApp();
                            }
                            else
                            {
                                AppendLog("UPDATER", "Failed to apply update: " + errMsg, Color.Salmon);
                                MessageBox.Show("Update failed: " + errMsg, "Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
                            }
                        }));
                    }
                }
                catch (WebException wex)
                {
                    string body = "";
                    try
                    {
                        if (wex.Response != null)
                        {
                            using (StreamReader errSr = new StreamReader(wex.Response.GetResponseStream()))
                            {
                                body = errSr.ReadToEnd();
                            }
                        }
                    }
                    catch { }
                    string parsedErr = ExtractJsonError(body, wex.Message);
                    this.BeginInvoke(new Action(delegate {
                        AppendLog("UPDATER", "Failed to apply update: " + parsedErr, Color.Salmon);
                        MessageBox.Show("Update failed: " + parsedErr, "Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }));
                }
                catch (Exception ex)
                {
                    this.BeginInvoke(new Action(delegate {
                        AppendLog("UPDATER", "Failed to apply update: " + ex.Message, Color.Salmon);
                        MessageBox.Show("Update failed: " + ex.Message, "Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }));
                }
            });
        }

        // =========================================================================
        // System Tray & Window Lifecycle
        // =========================================================================

        private class DarkTrayColorTable : ProfessionalColorTable
        {
            public override Color MenuItemSelected { get { return BtnHover; } }
            public override Color MenuItemBorder { get { return BorderStrong; } }
            public override Color MenuBorder { get { return BorderSubtle; } }
            public override Color ToolStripDropDownBackground { get { return BgCard; } }
            public override Color ImageMarginGradientBegin { get { return BgSurface; } }
            public override Color ImageMarginGradientMiddle { get { return BgSurface; } }
            public override Color ImageMarginGradientEnd { get { return BgSurface; } }
            public override Color SeparatorDark { get { return BorderSubtle; } }
        }

        private void SetupSystemTray()
        {
            _trayMenu = new ContextMenuStrip();
            _trayMenu.Renderer = new ToolStripProfessionalRenderer(new DarkTrayColorTable());
            _trayMenu.BackColor = BgCard;
            _trayMenu.ForeColor = TextPrimary;
            _trayMenu.Items.Add("Open Worker Dashboard", null, new EventHandler(delegate(object s, EventArgs e) { ShowWindow(); }));
            _trayMenu.Items.Add(new ToolStripSeparator());
            _trayMenu.Items.Add("Start Price Scrape", null, new EventHandler(delegate(object s, EventArgs e) { TriggerApi("prices/start"); }));
            _trayMenu.Items.Add("Start Offer Scrape", null, new EventHandler(delegate(object s, EventArgs e) { TriggerApi("offers/start"); }));
            _trayMenu.Items.Add("Start FBF Recall Scrape", null, new EventHandler(delegate(object s, EventArgs e) { TriggerApi("recalls/start"); }));
            _trayMenu.Items.Add("Run Full Pipeline", null, new EventHandler(delegate(object s, EventArgs e) { TriggerApi("pipeline/start"); }));
            _trayMenu.Items.Add(new ToolStripSeparator());
            _trayMenu.Items.Add("Exit Worker", null, new EventHandler(delegate(object s, EventArgs e) { ExitApp(); }));

            _trayIcon = new NotifyIcon();
            _trayIcon.Text = "Flipkart Scraper Desktop Worker";
            _trayIcon.Icon = SystemIcons.Application;
            _trayIcon.ContextMenuStrip = _trayMenu;
            _trayIcon.Visible = true;
            _trayIcon.DoubleClick += new EventHandler(delegate(object s, EventArgs e) { ShowWindow(); });
        }

        private void StartShowWindowListener()
        {
            try
            {
                bool createdNewEvent;
                _showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, ResolveShowEventName(_port), out createdNewEvent);
                Thread t = new Thread(new ThreadStart(delegate()
                {
                    while (!_shuttingDown && _showEvent != null)
                    {
                        try
                        {
                            if (_showEvent.WaitOne())
                            {
                                if (_shuttingDown) break;
                                try { this.BeginInvoke(new Action(ShowWindow)); } catch { }
                            }
                        }
                        catch { break; }
                    }
                }));
                t.IsBackground = true;
                t.Start();
            }
            catch { }
        }

        private void ShowWindow()
        {
            this.Show();
            if (this.WindowState == FormWindowState.Minimized)
            {
                this.WindowState = FormWindowState.Normal;
            }
            bool prevTop = this.TopMost;
            this.TopMost = true;
            this.Activate();
            this.BringToFront();
            this.TopMost = prevTop;
            try { SetForegroundWindow(this.Handle); } catch { }
        }

        private void MainForm_Resize(object sender, EventArgs e)
        {
            if (this.WindowState == FormWindowState.Minimized)
            {
                this.Hide();
                if (_trayIcon != null)
                {
                    _trayIcon.ShowBalloonTip(2000, "Flipkart Scraper Worker", "Running in background. Double-click tray icon to restore.", ToolTipIcon.Info);
                }
            }
        }

        private void MainForm_FormClosing(object sender, FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.UserClosing)
            {
                DialogResult res = MessageBox.Show(
                    "Do you want to minimize to the System Tray to continue background scraping?\n\n(Click 'No' to completely exit the application)",
                    "Exit or Minimize?",
                    MessageBoxButtons.YesNoCancel,
                    MessageBoxIcon.Question
                );

                if (res == DialogResult.Yes)
                {
                    e.Cancel = true;
                    this.Hide();
                    return;
                }
                else if (res == DialogResult.Cancel)
                {
                    e.Cancel = true;
                    return;
                }
            }
            ExitApp();
        }

        private void ExitApp()
        {
            _shuttingDown = true;
            if (_showEvent != null)
            {
                try { _showEvent.Set(); } catch { }
                try { _showEvent.Close(); } catch { }
                _showEvent = null;
            }
            if (_trayIcon != null)
            {
                _trayIcon.Visible = false;
                _trayIcon.Dispose();
            }

            try
            {
                if (_engineProcess != null && !_engineProcess.HasExited)
                {
                    try
                    {
                        ProcessStartInfo psiKill = new ProcessStartInfo();
                        psiKill.FileName = "taskkill";
                        psiKill.Arguments = "/F /T /PID " + _engineProcess.Id;
                        psiKill.CreateNoWindow = true;
                        psiKill.UseShellExecute = false;
                        using (Process p = Process.Start(psiKill))
                        {
                            p.WaitForExit(2000);
                        }
                    }
                    catch
                    {
                        _engineProcess.Kill();
                    }
                }
            }
            catch { }

            Application.Exit();
        }
    }
}
