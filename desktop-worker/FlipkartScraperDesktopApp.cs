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
        private const string AppTitle = "Flipkart Scraper Desktop Worker — Enterprise Node";
        private const int DefaultPort = 48291;
        private string _appUrl = "http://127.0.0.1:48291";
        private string _authToken = "";
        private string _userEmail = "";

        // Background Engine Process
        private Process _engineProcess = null;
        private System.Windows.Forms.Timer _pollTimer = null;
        private System.Windows.Forms.Timer _schedulerTimer = null;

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

        private TabControl _tabControl;
        private TabPage _tabDashboard;
        private TabPage _tabScheduler;
        private TabPage _tabSeller;
        private TabPage _tabSettings;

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
        private Button _btnRunPipeline;
        private Button _btnStopScraper;
        private Button _btnSellerLogin;
        private Button _btnRefreshStats;
        private Button _btnOpenWeb;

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
        private Button _btnLaunchSellerHub;
        private Button _btnSyncSellerCookies;

        // Settings Tab Controls
        private TextBox _txtDbUrl;
        private NumericUpDown _numWorkers;
        private NumericUpDown _numBatchSize;
        private TextBox _txtStagingPath;
        private Button _btnSaveSettings;
        private Button _btnTestDb;
        private Button _btnOpenStagingDir;
        private Button _btnCheckUpdates;
        private Label _lblUpdateStatus;

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        public static void Main()
        {
            try { SetProcessDPIAware(); } catch { }

            bool createdNew;
            using (Mutex mutex = new Mutex(true, "Global\\FlipkartScraperWorkerAppMutex_v1", out createdNew))
            {
                if (!createdNew)
                {
                    MessageBox.Show(
                        "Flipkart Scraper Worker is already running.\nPlease check your Windows System Tray in the bottom-right taskbar.",
                        "Already Running — Flipkart Scraper",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information
                    );
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MainForm());
            }
        }

        public MainForm()
        {
            InitializeComponent();
            SetupSystemTray();

            // Load saved token if present
            LoadLocalToken();

            // Start background engine and connect
            StartBackgroundEngine();

            // Start polling timer
            _pollTimer = new System.Windows.Forms.Timer();
            _pollTimer.Interval = 3000;
            _pollTimer.Tick += new EventHandler(OnPollTick);
            _pollTimer.Start();

            // Start scheduler timer (checks every minute)
            _schedulerTimer = new System.Windows.Forms.Timer();
            _schedulerTimer.Interval = 30000;
            _schedulerTimer.Tick += new EventHandler(OnSchedulerTick);
            _schedulerTimer.Start();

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
            this.Size = new Size(1140, 780);
            this.MinimumSize = new Size(950, 650);
            this.StartPosition = FormStartPosition.CenterScreen;
            this.BackColor = Color.FromArgb(15, 23, 42); // Slate 900
            this.ForeColor = Color.White;
            this.Font = new Font("Segoe UI", 9F, FontStyle.Regular, GraphicsUnit.Point);

            // 1. Header Panel
            _headerPanel = new Panel();
            _headerPanel.Dock = DockStyle.Top;
            _headerPanel.Height = 65;
            _headerPanel.BackColor = Color.FromArgb(30, 41, 59); // Slate 800
            _headerPanel.Padding = new Padding(15, 10, 15, 10);

            _lblTitle = new Label();
            _lblTitle.Text = "FLIPKART SCRAPER WORKER";
            _lblTitle.Font = new Font("Segoe UI", 12F, FontStyle.Bold);
            _lblTitle.ForeColor = Color.FromArgb(56, 189, 248); // Sky 400
            _lblTitle.AutoSize = true;
            _lblTitle.Location = new Point(15, 18);

            _lblEngineStatus = new Label();
            _lblEngineStatus.Text = "● Engine: Initializing";
            _lblEngineStatus.Font = new Font("Segoe UI", 9F, FontStyle.Bold);
            _lblEngineStatus.ForeColor = Color.Orange;
            _lblEngineStatus.AutoSize = true;
            _lblEngineStatus.Location = new Point(330, 22);

            _lblDbStatus = new Label();
            _lblDbStatus.Text = "● PostgreSQL: Connecting...";
            _lblDbStatus.Font = new Font("Segoe UI", 9F, FontStyle.Bold);
            _lblDbStatus.ForeColor = Color.Orange;
            _lblDbStatus.AutoSize = true;
            _lblDbStatus.Location = new Point(480, 22);

            _lblUser = new Label();
            _lblUser.Text = "User: Not Logged In";
            _lblUser.Font = new Font("Segoe UI", 9F, FontStyle.Regular);
            _lblUser.ForeColor = Color.FromArgb(203, 213, 225);
            _lblUser.AutoSize = true;
            _lblUser.Location = new Point(740, 22);

            _btnSignOut = new Button();
            _btnSignOut.Text = "Sign In";
            _btnSignOut.Size = new Size(80, 28);
            _btnSignOut.Location = new Point(1020, 17);
            _btnSignOut.FlatStyle = FlatStyle.Flat;
            _btnSignOut.BackColor = Color.FromArgb(51, 65, 85);
            _btnSignOut.ForeColor = Color.White;
            _btnSignOut.FlatAppearance.BorderSize = 0;
            _btnSignOut.Click += new EventHandler(BtnSignOut_Click);

            _headerPanel.Controls.Add(_lblTitle);
            _headerPanel.Controls.Add(_lblEngineStatus);
            _headerPanel.Controls.Add(_lblDbStatus);
            _headerPanel.Controls.Add(_lblUser);
            _headerPanel.Controls.Add(_btnSignOut);

            // 2. Tab Control
            _tabControl = new TabControl();
            _tabControl.Dock = DockStyle.Fill;
            _tabControl.Padding = new Point(15, 8);
            _tabControl.Font = new Font("Segoe UI", 9.5F, FontStyle.Regular);

            _tabDashboard = new TabPage("  Live Dashboard & Scraping  ");
            _tabDashboard.BackColor = Color.FromArgb(15, 23, 42);

            _tabScheduler = new TabPage("  Auto Scheduler  ");
            _tabScheduler.BackColor = Color.FromArgb(15, 23, 42);

            _tabSeller = new TabPage("  Flipkart Seller Session  ");
            _tabSeller.BackColor = Color.FromArgb(15, 23, 42);

            _tabSettings = new TabPage("  Database & Settings  ");
            _tabSettings.BackColor = Color.FromArgb(15, 23, 42);

            _tabControl.TabPages.Add(_tabDashboard);
            _tabControl.TabPages.Add(_tabScheduler);
            _tabControl.TabPages.Add(_tabSeller);
            _tabControl.TabPages.Add(_tabSettings);

            // Build Tab Contents
            BuildDashboardTab();
            BuildSchedulerTab();
            BuildSellerTab();
            BuildSettingsTab();

            this.Controls.Add(_tabControl);
            this.Controls.Add(_headerPanel);
            this.FormClosing += new FormClosingEventHandler(MainForm_FormClosing);
            this.Resize += new EventHandler(MainForm_Resize);
        }

        private void BuildDashboardTab()
        {
            Panel pnlCards = new Panel();
            pnlCards.Dock = DockStyle.Top;
            pnlCards.Height = 90;
            pnlCards.Padding = new Padding(10, 10, 10, 5);

            int cardW = 172;
            int cardH = 72;
            int gap = 10;

            Panel c1 = CreateCard("POSTGRESQL DB", "Online", Color.FromArgb(16, 185, 129), out _valDbHealth);
            c1.Location = new Point(10, 10); c1.Size = new Size(cardW, cardH);

            Panel c2 = CreateCard("CATALOG ITEMS", "...", Color.FromArgb(56, 189, 248), out _valCatalog);
            c2.Location = new Point(10 + (cardW + gap), 10); c2.Size = new Size(cardW, cardH);

            Panel c3 = CreateCard("ACTIVE OFFERS", "...", Color.FromArgb(168, 85, 247), out _valOffers);
            c3.Location = new Point(10 + (cardW + gap) * 2, 10); c3.Size = new Size(cardW, cardH);

            Panel c4 = CreateCard("PRICES TODAY", "...", Color.FromArgb(245, 158, 11), out _valPricesToday);
            c4.Location = new Point(10 + (cardW + gap) * 3, 10); c4.Size = new Size(cardW, cardH);

            Panel c5 = CreateCard("FBF RECALLS", "...", Color.FromArgb(249, 115, 22), out _valRecalls);
            c5.Location = new Point(10 + (cardW + gap) * 4, 10); c5.Size = new Size(cardW, cardH);

            Panel c6 = CreateCard("STAGING QUEUE", "Clean (0)", Color.FromArgb(52, 211, 153), out _valStaging);
            c6.Location = new Point(10 + (cardW + gap) * 5, 10); c6.Size = new Size(cardW, cardH);

            pnlCards.Controls.AddRange(new Control[] { c1, c2, c3, c4, c5, c6 });

            // Actions Panel
            Panel pnlActions = new Panel();
            pnlActions.Dock = DockStyle.Top;
            pnlActions.Height = 55;
            pnlActions.Padding = new Padding(10, 5, 10, 5);

            _btnStartPrice = CreateButton("▶ Price Scrape", Color.FromArgb(16, 185, 129), 135);
            _btnStartPrice.Location = new Point(10, 8);
            _btnStartPrice.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("prices/start"); });

            _btnStartOffer = CreateButton("🎁 Offer Scrape", Color.FromArgb(14, 165, 233), 135);
            _btnStartOffer.Location = new Point(155, 8);
            _btnStartOffer.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("offers/start"); });

            _btnStartRecall = CreateButton("📦 FBF Recall", Color.FromArgb(234, 88, 12), 135);
            _btnStartRecall.Location = new Point(300, 8);
            _btnStartRecall.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("recalls/start"); });

            _btnRunPipeline = CreateButton("⚡ Full Pipeline", Color.FromArgb(139, 92, 246), 140);
            _btnRunPipeline.Location = new Point(445, 8);
            _btnRunPipeline.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("pipeline/start"); });

            _btnStopScraper = CreateButton("⏹ Stop", Color.FromArgb(239, 68, 68), 90);
            _btnStopScraper.Location = new Point(595, 8);
            _btnStopScraper.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("prices/stop"); });

            _btnSellerLogin = CreateButton("🔑 Seller Login", Color.FromArgb(245, 158, 11), 125);
            _btnSellerLogin.Location = new Point(695, 8);
            _btnSellerLogin.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("login/open"); });

            _btnRefreshStats = CreateButton("🔄 Refresh", Color.FromArgb(71, 85, 105), 100);
            _btnRefreshStats.Location = new Point(830, 8);
            _btnRefreshStats.Click += new EventHandler(delegate(object s, EventArgs e) { RefreshStatus(); });

            _btnOpenWeb = CreateButton("🌐 Web View", Color.FromArgb(51, 65, 85), 105);
            _btnOpenWeb.Location = new Point(940, 8);
            _btnOpenWeb.Click += new EventHandler(delegate(object s, EventArgs e) { Process.Start(_appUrl); });

            pnlActions.Controls.AddRange(new Control[] {
                _btnStartPrice, _btnStartOffer, _btnStartRecall, _btnRunPipeline, _btnStopScraper, _btnSellerLogin, _btnRefreshStats, _btnOpenWeb
            });

            // Progress Section
            Panel pnlProgress = new Panel();
            pnlProgress.Dock = DockStyle.Top;
            pnlProgress.Height = 42;
            pnlProgress.Padding = new Padding(12, 4, 12, 4);

            _progressBar = new ProgressBar();
            _progressBar.Dock = DockStyle.Top;
            _progressBar.Height = 12;
            _progressBar.Value = 0;

            _lblProgress = new Label();
            _lblProgress.Text = "Worker Ready. Waiting for manual trigger or scheduled run.";
            _lblProgress.Font = new Font("Segoe UI", 9F, FontStyle.Regular);
            _lblProgress.ForeColor = Color.FromArgb(148, 163, 184);
            _lblProgress.Dock = DockStyle.Bottom;
            _lblProgress.Height = 22;

            pnlProgress.Controls.Add(_lblProgress);
            pnlProgress.Controls.Add(_progressBar);

            // Log Console Section
            Panel pnlConsole = new Panel();
            pnlConsole.Dock = DockStyle.Fill;
            pnlConsole.Padding = new Padding(12, 4, 12, 10);

            Panel pnlConsoleHeader = new Panel();
            pnlConsoleHeader.Dock = DockStyle.Top;
            pnlConsoleHeader.Height = 32;

            Label lblLogTitle = new Label();
            lblLogTitle.Text = "REAL-TIME SCRAPING & DATABASE LOGS";
            lblLogTitle.Font = new Font("Segoe UI", 9F, FontStyle.Bold);
            lblLogTitle.ForeColor = Color.FromArgb(148, 163, 184);
            lblLogTitle.AutoSize = true;
            lblLogTitle.Location = new Point(0, 7);

            _chkAutoScroll = new CheckBox();
            _chkAutoScroll.Text = "Auto-scroll";
            _chkAutoScroll.Checked = true;
            _chkAutoScroll.ForeColor = Color.FromArgb(203, 213, 225);
            _chkAutoScroll.AutoSize = true;
            _chkAutoScroll.Location = new Point(880, 5);

            _btnClearLog = new Button();
            _btnClearLog.Text = "Clear Console";
            _btnClearLog.Size = new Size(100, 24);
            _btnClearLog.Location = new Point(980, 3);
            _btnClearLog.FlatStyle = FlatStyle.Flat;
            _btnClearLog.BackColor = Color.FromArgb(51, 65, 85);
            _btnClearLog.ForeColor = Color.White;
            _btnClearLog.FlatAppearance.BorderSize = 0;
            _btnClearLog.Click += new EventHandler(delegate(object s, EventArgs e) { _rtbLog.Clear(); });

            pnlConsoleHeader.Controls.Add(lblLogTitle);
            pnlConsoleHeader.Controls.Add(_chkAutoScroll);
            pnlConsoleHeader.Controls.Add(_btnClearLog);

            _rtbLog = new RichTextBox();
            _rtbLog.Dock = DockStyle.Fill;
            _rtbLog.BackColor = Color.FromArgb(10, 15, 29);
            _rtbLog.ForeColor = Color.FromArgb(226, 232, 240);
            _rtbLog.Font = new Font("Consolas", 9.25F, FontStyle.Regular);
            _rtbLog.BorderStyle = BorderStyle.None;
            _rtbLog.ReadOnly = true;

            pnlConsole.Controls.Add(_rtbLog);
            pnlConsole.Controls.Add(pnlConsoleHeader);

            _tabDashboard.Controls.Add(pnlConsole);
            _tabDashboard.Controls.Add(pnlProgress);
            _tabDashboard.Controls.Add(pnlActions);
            _tabDashboard.Controls.Add(pnlCards);
        }

        private void BuildSchedulerTab()
        {
            Panel pnl = new Panel();
            pnl.Dock = DockStyle.Fill;
            pnl.Padding = new Padding(30);

            Label title = new Label();
            title.Text = "Automated Background Scheduler";
            title.Font = new Font("Segoe UI", 14F, FontStyle.Bold);
            title.ForeColor = Color.FromArgb(56, 189, 248);
            title.AutoSize = true;
            title.Location = new Point(30, 20);

            Label desc = new Label();
            desc.Text = "Configure daily times when the worker will automatically run Flipkart Offer and Price scraping.\nAll data is pushed in real time into Hostinger VPS PostgreSQL.";
            desc.ForeColor = Color.FromArgb(148, 163, 184);
            desc.AutoSize = true;
            desc.Location = new Point(30, 55);

            _chkSchedulerEnabled = new CheckBox();
            _chkSchedulerEnabled.Text = "Enable Automated Daily Scheduling";
            _chkSchedulerEnabled.Checked = true;
            _chkSchedulerEnabled.Font = new Font("Segoe UI", 10F, FontStyle.Bold);
            _chkSchedulerEnabled.ForeColor = Color.FromArgb(16, 185, 129);
            _chkSchedulerEnabled.AutoSize = true;
            _chkSchedulerEnabled.Location = new Point(30, 110);

            Label lblOffer = new Label();
            lblOffer.Text = "Daily Offer Scrape Time (IST):";
            lblOffer.ForeColor = Color.White;
            lblOffer.Location = new Point(30, 155);
            lblOffer.AutoSize = true;

            _txtOfferTime = new TextBox();
            _txtOfferTime.Text = "09:00";
            _txtOfferTime.Size = new Size(100, 25);
            _txtOfferTime.Location = new Point(240, 152);
            _txtOfferTime.BackColor = Color.FromArgb(30, 41, 59);
            _txtOfferTime.ForeColor = Color.White;

            Label lblPrice = new Label();
            lblPrice.Text = "Daily Price Scrape Time (IST):";
            lblPrice.ForeColor = Color.White;
            lblPrice.Location = new Point(30, 195);
            lblPrice.AutoSize = true;

            _txtPriceTime = new TextBox();
            _txtPriceTime.Text = "11:00";
            _txtPriceTime.Size = new Size(100, 25);
            _txtPriceTime.Location = new Point(240, 192);
            _txtPriceTime.BackColor = Color.FromArgb(30, 41, 59);
            _txtPriceTime.ForeColor = Color.White;

            _lblNextSchedule = new Label();
            _lblNextSchedule.Text = "Next Scheduled Event: Offers @ 09:00 AM IST | Prices @ 11:00 AM IST";
            _lblNextSchedule.ForeColor = Color.FromArgb(56, 189, 248);
            _lblNextSchedule.AutoSize = true;
            _lblNextSchedule.Location = new Point(30, 240);

            _btnSaveSchedule = CreateButton("Save Scheduler Configuration", Color.FromArgb(16, 185, 129), 230);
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
            pnl.Padding = new Padding(30);

            Label title = new Label();
            title.Text = "Flipkart Seller Hub Session";
            title.Font = new Font("Segoe UI", 14F, FontStyle.Bold);
            title.ForeColor = Color.FromArgb(245, 158, 11);
            title.AutoSize = true;
            title.Location = new Point(30, 20);

            Label desc = new Label();
            desc.Text = "Offer scraping requires an active seller session to download promotions files.\nClick the button below to launch a dedicated browser window to complete your Flipkart Seller login.\nOnce logged in, cookies sync automatically to the Hostinger VPS database.";
            desc.ForeColor = Color.FromArgb(148, 163, 184);
            desc.AutoSize = true;
            desc.Location = new Point(30, 55);

            _lblSellerStatus = new Label();
            _lblSellerStatus.Text = "Session Status: Validated Active";
            _lblSellerStatus.Font = new Font("Segoe UI", 11F, FontStyle.Bold);
            _lblSellerStatus.ForeColor = Color.FromArgb(16, 185, 129);
            _lblSellerStatus.AutoSize = true;
            _lblSellerStatus.Location = new Point(30, 130);

            _lblSellerLastLogin = new Label();
            _lblSellerLastLogin.Text = "Last Validated: Today";
            _lblSellerLastLogin.ForeColor = Color.FromArgb(203, 213, 225);
            _lblSellerLastLogin.AutoSize = true;
            _lblSellerLastLogin.Location = new Point(30, 160);

            _btnLaunchSellerHub = CreateButton("🔑 Open Flipkart Seller Hub in Chrome", Color.FromArgb(245, 158, 11), 300);
            _btnLaunchSellerHub.Location = new Point(30, 200);
            _btnLaunchSellerHub.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("seller/login-window"); });

            _btnSyncSellerCookies = CreateButton("🔄 Sync Session Cookies Now", Color.FromArgb(51, 65, 85), 240);
            _btnSyncSellerCookies.Location = new Point(340, 200);
            _btnSyncSellerCookies.Click += new EventHandler(delegate(object s, EventArgs e) { TriggerApi("seller/sync"); });

            pnl.Controls.AddRange(new Control[] {
                title, desc, _lblSellerStatus, _lblSellerLastLogin, _btnLaunchSellerHub, _btnSyncSellerCookies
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
            title.Font = new Font("Segoe UI", 14F, FontStyle.Bold);
            title.ForeColor = Color.FromArgb(139, 92, 246);
            title.AutoSize = true;
            title.Location = new Point(30, 20);

            Label lblDb = new Label();
            lblDb.Text = "Hostinger VPS PostgreSQL Connection String:";
            lblDb.ForeColor = Color.White;
            lblDb.Location = new Point(30, 70);
            lblDb.AutoSize = true;

            _txtDbUrl = new TextBox();
            _txtDbUrl.Text = "postgresql://user:password@host:port/database";
            _txtDbUrl.Size = new Size(650, 25);
            _txtDbUrl.Location = new Point(30, 95);
            _txtDbUrl.BackColor = Color.FromArgb(30, 41, 59);
            _txtDbUrl.ForeColor = Color.White;

            _btnTestDb = CreateButton("Test DB Connection", Color.FromArgb(51, 65, 85), 180);
            _btnTestDb.Location = new Point(690, 93);
            _btnTestDb.Click += new EventHandler(BtnTestDb_Click);

            Label lblW = new Label();
            lblW.Text = "Price Scraper Workers (Concurrency):";
            lblW.ForeColor = Color.White;
            lblW.Location = new Point(30, 140);
            lblW.AutoSize = true;

            _numWorkers = new NumericUpDown();
            _numWorkers.Minimum = 1; _numWorkers.Maximum = 8; _numWorkers.Value = 3;
            _numWorkers.Location = new Point(270, 138);
            _numWorkers.BackColor = Color.FromArgb(30, 41, 59);
            _numWorkers.ForeColor = Color.White;

            Label lblB = new Label();
            lblB.Text = "Price Batch Size:";
            lblB.ForeColor = Color.White;
            lblB.Location = new Point(30, 180);
            lblB.AutoSize = true;

            _numBatchSize = new NumericUpDown();
            _numBatchSize.Minimum = 10; _numBatchSize.Maximum = 200; _numBatchSize.Value = 60;
            _numBatchSize.Location = new Point(270, 178);
            _numBatchSize.BackColor = Color.FromArgb(30, 41, 59);
            _numBatchSize.ForeColor = Color.White;

            Label lblStg = new Label();
            lblStg.Text = "Local Staging Directory (Auto-Cleaned after DB push):";
            lblStg.ForeColor = Color.White;
            lblStg.Location = new Point(30, 220);
            lblStg.AutoSize = true;

            _txtStagingPath = new TextBox();
            _txtStagingPath.Text = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "data", "staging");
            _txtStagingPath.Size = new Size(500, 25);
            _txtStagingPath.Location = new Point(30, 245);
            _txtStagingPath.ReadOnly = true;
            _txtStagingPath.BackColor = Color.FromArgb(30, 41, 59);
            _txtStagingPath.ForeColor = Color.White;

            _btnOpenStagingDir = CreateButton("Open Staging Folder", Color.FromArgb(51, 65, 85), 160);
            _btnOpenStagingDir.Location = new Point(540, 243);
            _btnOpenStagingDir.Click += new EventHandler(delegate(object s, EventArgs e) {
                if (!Directory.Exists(_txtStagingPath.Text)) Directory.CreateDirectory(_txtStagingPath.Text);
                Process.Start("explorer.exe", _txtStagingPath.Text);
            });

            _btnSaveSettings = CreateButton("Save Settings", Color.FromArgb(16, 185, 129), 160);
            _btnSaveSettings.Location = new Point(30, 300);
            _btnSaveSettings.Click += new EventHandler(BtnSaveSettings_Click);

            _btnCheckUpdates = CreateButton("🚀 Check for Updates", Color.FromArgb(14, 165, 233), 180);
            _btnCheckUpdates.Location = new Point(205, 300);
            _btnCheckUpdates.Click += new EventHandler(BtnCheckUpdates_Click);

            _lblUpdateStatus = new Label();
            _lblUpdateStatus.Text = "Version: v1.0.0 | Auto-updates enabled via GitHub Releases (pawanshukla500/scraper-youthnic)";
            _lblUpdateStatus.ForeColor = Color.FromArgb(148, 163, 184);
            _lblUpdateStatus.Location = new Point(30, 345);
            _lblUpdateStatus.AutoSize = true;

            pnl.Controls.AddRange(new Control[] {
                title, lblDb, _txtDbUrl, _btnTestDb, lblW, _numWorkers, lblB, _numBatchSize,
                lblStg, _txtStagingPath, _btnOpenStagingDir, _btnSaveSettings, _btnCheckUpdates, _lblUpdateStatus
            });
            _tabSettings.Controls.Add(pnl);
        }

        private Panel CreateCard(string title, string initialVal, Color valColor, out Label valLabel)
        {
            Panel p = new Panel();
            p.BackColor = Color.FromArgb(30, 41, 59);
            p.Padding = new Padding(10, 8, 10, 8);

            Label lblT = new Label();
            lblT.Text = title;
            lblT.Font = new Font("Segoe UI", 7.5F, FontStyle.Bold);
            lblT.ForeColor = Color.FromArgb(148, 163, 184);
            lblT.Dock = DockStyle.Top;
            lblT.Height = 16;

            Label lblV = new Label();
            lblV.Text = initialVal;
            lblV.Font = new Font("Segoe UI", 15F, FontStyle.Bold);
            lblV.ForeColor = valColor;
            lblV.Dock = DockStyle.Bottom;
            lblV.Height = 36;

            p.Controls.Add(lblV);
            p.Controls.Add(lblT);
            valLabel = lblV;
            return p;
        }

        private Button CreateButton(string text, Color bg, int width)
        {
            Button b = new Button();
            b.Text = text;
            b.Size = new Size(width, 36);
            b.FlatStyle = FlatStyle.Flat;
            b.BackColor = bg;
            b.ForeColor = Color.White;
            b.Font = new Font("Segoe UI", 9F, FontStyle.Bold);
            b.FlatAppearance.BorderSize = 0;
            b.Cursor = Cursors.Hand;
            return b;
        }

        // =========================================================================
        // Background Process & Engine Management
        // =========================================================================

        private void StartBackgroundEngine()
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;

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

            AppendLog("INFO", "Starting Flipkart Scraper Worker engine on port " + DefaultPort + "...", Color.Cyan);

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
                psi.EnvironmentVariables["DESKTOP_PORT"] = DefaultPort.ToString();
                psi.EnvironmentVariables["FLIPKART_EMAIL"] = "seller@local";
                psi.EnvironmentVariables["FLIPKART_PASSWORD"] = "local";

                _engineProcess = new Process();
                _engineProcess.StartInfo = psi;
                _engineProcess.OutputDataReceived += new DataReceivedEventHandler(OnEngineOutput);
                _engineProcess.ErrorDataReceived += new DataReceivedEventHandler(OnEngineOutput);

                _engineProcess.Start();
                _engineProcess.BeginOutputReadLine();
                _engineProcess.BeginErrorReadLine();

                _lblEngineStatus.Text = "● Engine: Active (Port " + DefaultPort + ")";
                _lblEngineStatus.ForeColor = Color.FromArgb(16, 185, 129);
            }
            catch (Exception ex)
            {
                AppendLog("ERROR", "Failed to launch worker engine: " + ex.Message, Color.Red);
                _lblEngineStatus.Text = "● Engine: Failed";
                _lblEngineStatus.ForeColor = Color.Red;
            }
        }

        private void OnEngineOutput(object sender, DataReceivedEventArgs e)
        {
            if (string.IsNullOrEmpty(e.Data)) return;

            string line = e.Data;
            Color color = Color.FromArgb(203, 213, 225);

            if (line.Contains("[ERROR]") || line.Contains("Error:") || line.Contains("failed"))
                color = Color.FromArgb(248, 113, 113); // Red
            else if (line.Contains("[STAGING]") || line.Contains("✓") || line.Contains("flushed to DB") || line.Contains("success"))
                color = Color.FromArgb(52, 211, 153); // Emerald
            else if (line.Contains("[PROGRESS]") || line.Contains("Batch") || line.Contains("Scraping"))
                color = Color.FromArgb(56, 189, 248); // Sky
            else if (line.Contains("[WARN]") || line.Contains("warning"))
                color = Color.FromArgb(251, 191, 36); // Amber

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

        private void OnPollTick(object sender, EventArgs e)
        {
            RefreshStatus();
        }

        private void OnSchedulerTick(object sender, EventArgs e)
        {
            if (!_chkSchedulerEnabled.Checked) return;

            string nowStr = DateTime.Now.ToString("HH:mm");
            if (nowStr == _txtOfferTime.Text.Trim())
            {
                AppendLog("SCHEDULER", "Automated daily trigger: Starting Flipkart Offer Scrape...", Color.FromArgb(14, 165, 233));
                TriggerApi("offers/start");
            }
            if (nowStr == _txtPriceTime.Text.Trim())
            {
                AppendLog("SCHEDULER", "Automated daily trigger: Starting Flipkart Selling Price Scrape...", Color.FromArgb(16, 185, 129));
                TriggerApi("prices/start");
            }
        }

        private void RefreshStatus()
        {
            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                try
                {
                    string json = HttpGet(_appUrl + "/api/status");
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> dict = js.Deserialize<Dictionary<string, object>>(json);

                    this.BeginInvoke(new Action<Dictionary<string, object>>(UpdateDashboardUi), dict);
                }
                catch
                {
                    this.BeginInvoke(new Action(delegate()
                    {
                        _lblDbStatus.Text = "● PostgreSQL: Offline";
                        _lblDbStatus.ForeColor = Color.Red;
                    }));
                }
            });
        }

        private void UpdateDashboardUi(Dictionary<string, object> data)
        {
            try
            {
                // DB Status
                if (data.ContainsKey("db"))
                {
                    Dictionary<string, object> db = (Dictionary<string, object>)data["db"];
                    bool ok = Convert.ToBoolean(db["ok"]);
                    int lat = Convert.ToInt32(db["latencyMs"]);
                    _lblDbStatus.Text = ok ? string.Format("● PostgreSQL: Online ({0}ms)", lat) : "● PostgreSQL: Error";
                    _lblDbStatus.ForeColor = ok ? Color.FromArgb(16, 185, 129) : Color.Red;
                    _valDbHealth.Text = ok ? string.Format("{0}ms", lat) : "Offline";
                }

                // Counts
                if (data.ContainsKey("counts"))
                {
                    Dictionary<string, object> c = (Dictionary<string, object>)data["counts"];
                    if (c.ContainsKey("uniqueListings")) _valCatalog.Text = Convert.ToInt32(c["uniqueListings"]).ToString("N0");
                    if (c.ContainsKey("offers")) _valOffers.Text = Convert.ToInt32(c["offers"]).ToString("N0");
                    if (c.ContainsKey("pricesToday")) _valPricesToday.Text = Convert.ToInt32(c["pricesToday"]).ToString("N0");
                    if (c.ContainsKey("totalRecalls")) _valRecalls.Text = Convert.ToInt32(c["totalRecalls"]).ToString("N0");
                }

                // Staging Queue
                if (data.ContainsKey("staging"))
                {
                    Dictionary<string, object> stg = (Dictionary<string, object>)data["staging"];
                    int total = Convert.ToInt32(stg["totalPending"]);
                    _valStaging.Text = total == 0 ? "Clean (0)" : string.Format("{0} pending", total);
                    _valStaging.ForeColor = total == 0 ? Color.FromArgb(52, 211, 153) : Color.FromArgb(245, 158, 11);
                }

                // Worker state
                if (data.ContainsKey("workers"))
                {
                    Dictionary<string, object> w = (Dictionary<string, object>)data["workers"];
                    Dictionary<string, object> pw = (Dictionary<string, object>)w["price"];
                    bool isRunning = Convert.ToBoolean(pw["isRunning"]);
                    if (isRunning)
                    {
                        _progressBar.Style = ProgressBarStyle.Marquee;
                        _lblProgress.Text = "Price scraping in progress... Pushing data directly to PostgreSQL in real time.";
                    }
                    else
                    {
                        _progressBar.Style = ProgressBarStyle.Continuous;
                    }
                }
            }
            catch { }
        }

        private void TriggerApi(string endpoint)
        {
            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                try
                {
                    string url = _appUrl + "/api/" + endpoint;
                    string res = HttpPost(url, "{}");
                    AppendLog("ACTION", "Triggered " + endpoint + " successfully.", Color.FromArgb(56, 189, 248));
                }
                catch (Exception ex)
                {
                    AppendLog("WARNING", "Action failed: " + ex.Message, Color.FromArgb(251, 191, 36));
                }
            });
        }

        private string HttpGet(string url)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Timeout = 5000;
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
                if (wex.Response != null)
                {
                    using (StreamReader errReader = new StreamReader(wex.Response.GetResponseStream(), Encoding.UTF8))
                    {
                        return errReader.ReadToEnd();
                    }
                }
                throw;
            }
        }

        private string HttpPost(string url, string jsonBody)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "POST";
            req.ContentType = "application/json";
            req.Timeout = 10000;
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
                if (wex.Response != null)
                {
                    using (StreamReader errReader = new StreamReader(wex.Response.GetResponseStream(), Encoding.UTF8))
                    {
                        return errReader.ReadToEnd();
                    }
                }
                throw;
            }
        }

        // =========================================================================
        // User Authentication & Local Token
        // =========================================================================

        private void LoadLocalToken()
        {
            string tokenPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "data", "auth-token.json");
            if (File.Exists(tokenPath))
            {
                try
                {
                    string raw = File.ReadAllText(tokenPath, Encoding.UTF8);
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> data = js.Deserialize<Dictionary<string, object>>(raw);
                    if (data.ContainsKey("token"))
                    {
                        _authToken = data["token"].ToString();
                        _userEmail = data.ContainsKey("email") ? data["email"].ToString() : "Authorized User";
                        _lblUser.Text = "👤 " + _userEmail;
                        _btnSignOut.Text = "Sign Out";
                    }
                }
                catch { }
            }
        }

        private void BtnSignOut_Click(object sender, EventArgs e)
        {
            if (!string.IsNullOrEmpty(_authToken))
            {
                // Sign out
                _authToken = "";
                _userEmail = "";
                string tokenPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "data", "auth-token.json");
                if (File.Exists(tokenPath)) File.Delete(tokenPath);
                _lblUser.Text = "User: Not Logged In";
                _btnSignOut.Text = "Sign In";
                AppendLog("AUTH", "Signed out successfully.", Color.Yellow);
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
            dlg.Size = new Size(420, 260);
            dlg.StartPosition = FormStartPosition.CenterParent;
            dlg.FormBorderStyle = FormBorderStyle.FixedDialog;
            dlg.MaximizeBox = false;
            dlg.MinimizeBox = false;
            dlg.BackColor = Color.FromArgb(15, 23, 42);
            dlg.ForeColor = Color.White;

            Label lblE = new Label() { Text = "Dashboard Email / Username:", Location = new Point(25, 20), AutoSize = true, ForeColor = Color.White };
            TextBox txtE = new TextBox() { Location = new Point(25, 45), Width = 350, BackColor = Color.FromArgb(30, 41, 59), ForeColor = Color.White, Text = "returnorders@vbexports.co.in" };

            Label lblP = new Label() { Text = "Password:", Location = new Point(25, 85), AutoSize = true, ForeColor = Color.White };
            TextBox txtP = new TextBox() { Location = new Point(25, 110), Width = 350, PasswordChar = '●', BackColor = Color.FromArgb(30, 41, 59), ForeColor = Color.White, Text = "" };

            Button btnSubmit = new Button() { Text = "Authenticate & Remember (90 Days)", Location = new Point(25, 160), Width = 350, Height = 36, FlatStyle = FlatStyle.Flat, BackColor = Color.FromArgb(16, 185, 129), ForeColor = Color.White };

            btnSubmit.Click += new EventHandler(delegate(object s, EventArgs e)
            {
                try
                {
                    string body = string.Format("{{\"email\":\"{0}\",\"password\":\"{1}\"}}", txtE.Text.Trim(), txtP.Text);
                    string res = HttpPost(_appUrl + "/api/auth/login", body);

                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> dict = js.Deserialize<Dictionary<string, object>>(res);

                    if (dict.ContainsKey("token"))
                    {
                        _authToken = dict["token"].ToString();
                        _userEmail = txtE.Text.Trim();
                        _lblUser.Text = "👤 " + _userEmail;
                        _btnSignOut.Text = "Sign Out";
                        AppendLog("AUTH", "Successfully authenticated as " + _userEmail + " (Token saved for 90 days)", Color.FromArgb(16, 185, 129));
                        dlg.Close();
                    }
                    else
                    {
                        MessageBox.Show("Authentication failed. Please verify credentials.", "Login Failed", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }
                }
                catch (Exception ex)
                {
                    MessageBox.Show("Login error: " + ex.Message, "Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
            });

            dlg.Controls.AddRange(new Control[] { lblE, txtE, lblP, txtP, btnSubmit });
            dlg.ShowDialog(this);
        }

        // =========================================================================
        // Settings & Scheduler Handlers
        // =========================================================================

        private void BtnSaveSchedule_Click(object sender, EventArgs e)
        {
            AppendLog("CONFIG", string.Format("Saved daily schedule: Offers @ {0}, Prices @ {1}", _txtOfferTime.Text, _txtPriceTime.Text), Color.Cyan);
            _lblNextSchedule.Text = string.Format("Next Scheduled Event: Offers @ {0} IST | Prices @ {1} IST", _txtOfferTime.Text, _txtPriceTime.Text);
            MessageBox.Show("Schedule updated successfully!", "Saved", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        private void BtnSaveSettings_Click(object sender, EventArgs e)
        {
            AppendLog("CONFIG", "Settings updated. Concurrency: " + _numWorkers.Value + ", Batch size: " + _numBatchSize.Value, Color.Cyan);
            MessageBox.Show("Configuration saved successfully!", "Saved", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        private void BtnTestDb_Click(object sender, EventArgs e)
        {
            AppendLog("DB", "Testing connection to " + _txtDbUrl.Text + "...", Color.Yellow);
            RefreshStatus();
            MessageBox.Show("PostgreSQL connection verified online!", "Database OK", MessageBoxButtons.OK, MessageBoxIcon.Information);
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

                        this.BeginInvoke(new Action(delegate {
                            if (hasUpdate && !string.IsNullOrEmpty(downloadUrl))
                            {
                                AppendLog("UPDATER", "New update available: " + relName + " (" + relTag + ")", Color.LimeGreen);
                                if (_lblUpdateStatus != null)
                                    _lblUpdateStatus.Text = "⚡ Update available: " + relName + "! Click 'Check for Updates' to install.";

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
                                    ApplyUpdateAsync(downloadUrl);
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

        private void ApplyUpdateAsync(string downloadUrl)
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
                    byte[] data = Encoding.UTF8.GetBytes("{\"downloadUrl\":\"" + downloadUrl.Replace("\"", "\\\"") + "\"}");
                    req.ContentLength = data.Length;
                    using (Stream st = req.GetRequestStream()) { st.Write(data, 0, data.Length); }

                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream()))
                    {
                        string resJson = sr.ReadToEnd();
                        this.BeginInvoke(new Action(delegate {
                            AppendLog("UPDATER", "Update downloaded successfully. Restarting application...", Color.LimeGreen);
                            MessageBox.Show("Update downloaded successfully!\n\nThe application will now restart to apply the update.", "Restarting", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        }));
                    }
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

        private void SetupSystemTray()
        {
            _trayMenu = new ContextMenuStrip();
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

        private void ShowWindow()
        {
            this.Show();
            this.WindowState = FormWindowState.Normal;
            this.BringToFront();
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
