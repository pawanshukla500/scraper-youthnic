using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace FlipkartWorkerApp
{
    static class Program
    {
        private static Process _workerProcess = null;
        private static Process _browserProcess = null;
        private static NotifyIcon _trayIcon = null;
        private static ContextMenuStrip _trayMenu = null;
        private const string AppUrl = "http://127.0.0.1:48291";

        [STAThread]
        static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string baseDir = AppDomain.CurrentDomain.BaseDirectory;

            // 1. Locate Node.js Runtime
            string nodeExe = Path.Combine(baseDir, "engine", "runtime", "node.exe");
            if (!File.Exists(nodeExe)) nodeExe = Path.Combine(baseDir, "runtime", "node.exe");
            if (!File.Exists(nodeExe)) nodeExe = Path.Combine(baseDir, "node.exe");
            if (!File.Exists(nodeExe)) nodeExe = FindOnPath("node.exe");

            if (string.IsNullOrEmpty(nodeExe) || !File.Exists(nodeExe))
            {
                MessageBox.Show(
                    "Node.js runtime was not found.\n\nPlease extract the entire Flipkart-Scraper-Worker package before launching.",
                    "Flipkart Scraper Worker - Runtime Missing",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }

            // 2. Locate Server Script
            string serverScript = Path.Combine(baseDir, "src", "server.js");
            if (!File.Exists(serverScript)) serverScript = Path.Combine(baseDir, "engine", "src", "server.js");
            if (!File.Exists(serverScript)) serverScript = Path.Combine(baseDir, "desktop-worker", "src", "server.js");

            if (!File.Exists(serverScript))
            {
                MessageBox.Show(
                    "Server script (src\\server.js) was not found in the application directory.",
                    "Flipkart Scraper Worker - Error",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }

            // 3. Start Background Worker Server
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = nodeExe;
                psi.Arguments = "\"" + serverScript + "\"";
                psi.WorkingDirectory = Path.GetDirectoryName(serverScript);
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                psi.WindowStyle = ProcessWindowStyle.Hidden;

                _workerProcess = Process.Start(psi);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "Failed to start worker process:\n" + ex.Message,
                    "Startup Error",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }

            // 4. Wait for local server to respond
            WaitForServer(AppUrl, 10000);

            // 5. Setup System Tray Icon & Menu
            SetupTray();

            // 6. Launch Native Application Window (Chrome or Edge --app mode)
            LaunchAppWindow();

            // Run Windows Forms message loop
            Application.Run();
        }

        private static void SetupTray()
        {
            _trayMenu = new ContextMenuStrip();
            _trayMenu.Items.Add("Open Dashboard", null, new EventHandler(delegate(object s, EventArgs e) { LaunchAppWindow(); }));
            _trayMenu.Items.Add(new ToolStripSeparator());
            _trayMenu.Items.Add("Start Offer Scrape", null, new EventHandler(delegate(object s, EventArgs e) { TriggerApi("offers/start"); }));
            _trayMenu.Items.Add("Start Price Scrape", null, new EventHandler(delegate(object s, EventArgs e) { TriggerApi("prices/start"); }));
            _trayMenu.Items.Add("Run Full Pipeline", null, new EventHandler(delegate(object s, EventArgs e) { TriggerApi("pipeline/start"); }));
            _trayMenu.Items.Add(new ToolStripSeparator());
            _trayMenu.Items.Add("Check for Updates", null, new EventHandler(delegate(object s, EventArgs e) {
                LaunchAppWindow();
                TriggerApi("updater/check");
            }));
            _trayMenu.Items.Add(new ToolStripSeparator());
            _trayMenu.Items.Add("Exit Worker", null, new EventHandler(delegate(object s, EventArgs e) { ExitApplication(); }));

            _trayIcon = new NotifyIcon();
            _trayIcon.Text = "Flipkart Scraper Desktop Worker";
            _trayIcon.Icon = SystemIcons.Application;
            _trayIcon.ContextMenuStrip = _trayMenu;
            _trayIcon.Visible = true;
            _trayIcon.DoubleClick += new EventHandler(delegate(object s, EventArgs e) { LaunchAppWindow(); });

            _trayIcon.ShowBalloonTip(
                3000,
                "Flipkart Scraper Desktop Worker",
                "Worker node is online and connected to Hostinger VPS PostgreSQL.",
                ToolTipIcon.Info
            );
        }

        private static void LaunchAppWindow()
        {
            string browserPath = ResolveBrowser();
            if (string.IsNullOrEmpty(browserPath))
            {
                Process.Start(AppUrl);
                return;
            }

            try
            {
                if (_browserProcess != null && !_browserProcess.HasExited)
                {
                    // Already open, navigate
                    Process.Start(AppUrl);
                    return;
                }

                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = browserPath;
                psi.Arguments = "--app=" + AppUrl + " --window-size=1220,840";
                psi.UseShellExecute = false;

                _browserProcess = Process.Start(psi);
            }
            catch
            {
                Process.Start(AppUrl);
            }
        }

        private static string ResolveBrowser()
        {
            string[] paths = new string[]
            {
                @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Google\Chrome\Application\chrome.exe",
                @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Google\Chrome\Application\chrome.exe")
            };

            foreach (string p in paths)
            {
                if (File.Exists(p)) return p;
            }
            return null;
        }

        private static void WaitForServer(string url, int timeoutMs)
        {
            int elapsed = 0;
            while (elapsed < timeoutMs)
            {
                try
                {
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url + "/api/status");
                    req.Timeout = 1000;
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    {
                        if (resp.StatusCode == HttpStatusCode.OK) return;
                    }
                }
                catch
                {
                    Thread.Sleep(400);
                    elapsed += 400;
                }
            }
        }

        private static void TriggerApi(string endpoint)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(AppUrl + "/api/" + endpoint);
                req.Method = "POST";
                req.ContentType = "application/json";
                byte[] data = Encoding.UTF8.GetBytes("{}");
                req.ContentLength = data.Length;
                using (Stream stream = req.GetRequestStream())
                {
                    stream.Write(data, 0, data.Length);
                }
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    if (_trayIcon != null)
                    {
                        _trayIcon.ShowBalloonTip(2000, "Trigger Sent", "Action " + endpoint + " triggered successfully.", ToolTipIcon.Info);
                    }
                }
            }
            catch (Exception ex)
            {
                if (_trayIcon != null)
                {
                    _trayIcon.ShowBalloonTip(2500, "Trigger Notice", ex.Message, ToolTipIcon.Warning);
                }
            }
        }

        private static void ExitApplication()
        {
            if (_trayIcon != null)
            {
                _trayIcon.Visible = false;
                _trayIcon.Dispose();
            }

            try
            {
                if (_browserProcess != null && !_browserProcess.HasExited)
                {
                    _browserProcess.Kill();
                }
            }
            catch
            {
            }

            try
            {
                if (_workerProcess != null && !_workerProcess.HasExited)
                {
                    _workerProcess.Kill();
                }
            }
            catch
            {
            }

            Application.Exit();
            Environment.Exit(0);
        }

        private static string FindOnPath(string fileName)
        {
            string pathEnv = Environment.GetEnvironmentVariable("PATH");
            if (string.IsNullOrEmpty(pathEnv)) return null;

            foreach (string folder in pathEnv.Split(Path.PathSeparator))
            {
                try
                {
                    string fullPath = Path.Combine(folder.Trim(), fileName);
                    if (File.Exists(fullPath)) return fullPath;
                }
                catch
                {
                }
            }
            return null;
        }
    }
}
