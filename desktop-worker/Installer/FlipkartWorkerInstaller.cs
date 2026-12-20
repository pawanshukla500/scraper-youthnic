using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace FlipkartWorkerInstaller
{
    public class InstallerForm : Form
    {
        private const string AppName = "Flipkart Scraper Worker";
        private const string ExeName = "Flipkart-Scraper-Worker.exe";

        private Panel _headerPanel;
        private Label _lblTitle;
        private Label _lblSub;

        private Panel _bodyPanel;
        private Label _lblDest;
        private TextBox _txtDestPath;
        private Button _btnBrowse;
        private CheckBox _chkDesktopShortcut;
        private CheckBox _chkStartMenuShortcut;
        private CheckBox _chkLaunchAfter;

        private ProgressBar _progressBar;
        private Label _lblStatus;
        private Button _btnInstall;
        private Button _btnCancel;

        private bool _isInstalling = false;

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        // Unattended install, used by the release smoke test and for fleet roll-outs:
        //   Flipkart-Scraper-Worker-Setup.exe /silent [/dir=C:\Some\Folder]
        // Exit code 0 on success; on failure the error is written to %TEMP%\fdw-setup-error.log and the exit code is 1.
        [STAThread]
        public static int Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool silent = false;
            string silentDir = null;
            if (args != null)
            {
                foreach (string arg in args)
                {
                    if (string.Equals(arg, "/silent", StringComparison.OrdinalIgnoreCase) || string.Equals(arg, "--silent", StringComparison.OrdinalIgnoreCase))
                    {
                        silent = true;
                    }
                    else if (arg.StartsWith("/dir=", StringComparison.OrdinalIgnoreCase))
                    {
                        silentDir = arg.Substring(5).Trim('"');
                    }
                }
            }

            if (silent)
            {
                try
                {
                    InstallerForm form = new InstallerForm();
                    form.InstallSilently(silentDir);
                    return 0;
                }
                catch (Exception ex)
                {
                    try { File.WriteAllText(Path.Combine(Path.GetTempPath(), "fdw-setup-error.log"), ex.ToString()); } catch { }
                    return 1;
                }
            }

            Application.Run(new InstallerForm());
            return 0;
        }

        public void InstallSilently(string targetDir)
        {
            if (string.IsNullOrEmpty(targetDir)) targetDir = _txtDestPath.Text.Trim();
            PerformInstallation(targetDir);
        }

        public InstallerForm()
        {
            InitializeComponent();
        }

        private void InitializeComponent()
        {
            this.Text = AppName + " — Setup Wizard";
            this.Size = new Size(580, 420);
            this.StartPosition = FormStartPosition.CenterScreen;
            this.FormBorderStyle = FormBorderStyle.FixedDialog;
            this.MaximizeBox = false;
            this.MinimizeBox = false;
            this.BackColor = Color.FromArgb(15, 23, 42); // Slate 900
            this.ForeColor = Color.White;
            this.Font = new Font("Segoe UI", 9F, FontStyle.Regular);

            // Header Panel
            _headerPanel = new Panel();
            _headerPanel.Dock = DockStyle.Top;
            _headerPanel.Height = 75;
            _headerPanel.BackColor = Color.FromArgb(30, 41, 59);
            _headerPanel.Padding = new Padding(20, 15, 20, 10);

            _lblTitle = new Label();
            _lblTitle.Text = AppName;
            _lblTitle.Font = new Font("Segoe UI", 13F, FontStyle.Bold);
            _lblTitle.ForeColor = Color.FromArgb(56, 189, 248);
            _lblTitle.AutoSize = true;
            _lblTitle.Location = new Point(20, 12);

            _lblSub = new Label();
            _lblSub.Text = "Enterprise Scraping Worker Node for Windows";
            _lblSub.Font = new Font("Segoe UI", 9F, FontStyle.Regular);
            _lblSub.ForeColor = Color.FromArgb(203, 213, 225);
            _lblSub.AutoSize = true;
            _lblSub.Location = new Point(20, 38);

            _headerPanel.Controls.Add(_lblTitle);
            _headerPanel.Controls.Add(_lblSub);

            // Body Panel
            _bodyPanel = new Panel();
            _bodyPanel.Dock = DockStyle.Fill;
            _bodyPanel.Padding = new Padding(25, 20, 25, 20);

            _lblDest = new Label();
            _lblDest.Text = "Installation Folder:";
            _lblDest.AutoSize = true;
            _lblDest.Location = new Point(25, 20);
            _lblDest.ForeColor = Color.FromArgb(226, 232, 240);

            string defaultPath = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Programs",
                AppName
            );

            _txtDestPath = new TextBox();
            _txtDestPath.Text = defaultPath;
            _txtDestPath.Location = new Point(25, 45);
            _txtDestPath.Size = new Size(410, 25);
            _txtDestPath.BackColor = Color.FromArgb(30, 41, 59);
            _txtDestPath.ForeColor = Color.White;

            _btnBrowse = new Button();
            _btnBrowse.Text = "Browse...";
            _btnBrowse.Location = new Point(445, 43);
            _btnBrowse.Size = new Size(85, 27);
            _btnBrowse.FlatStyle = FlatStyle.Flat;
            _btnBrowse.BackColor = Color.FromArgb(51, 65, 85);
            _btnBrowse.ForeColor = Color.White;
            _btnBrowse.FlatAppearance.BorderSize = 0;
            _btnBrowse.Click += new EventHandler(BtnBrowse_Click);

            _chkDesktopShortcut = new CheckBox();
            _chkDesktopShortcut.Text = "Create a Desktop shortcut";
            _chkDesktopShortcut.Checked = true;
            _chkDesktopShortcut.AutoSize = true;
            _chkDesktopShortcut.Location = new Point(25, 90);
            _chkDesktopShortcut.ForeColor = Color.FromArgb(226, 232, 240);

            _chkStartMenuShortcut = new CheckBox();
            _chkStartMenuShortcut.Text = "Create a Start Menu shortcut";
            _chkStartMenuShortcut.Checked = true;
            _chkStartMenuShortcut.AutoSize = true;
            _chkStartMenuShortcut.Location = new Point(25, 120);
            _chkStartMenuShortcut.ForeColor = Color.FromArgb(226, 232, 240);

            _chkLaunchAfter = new CheckBox();
            _chkLaunchAfter.Text = "Launch " + AppName + " when setup finishes";
            _chkLaunchAfter.Checked = true;
            _chkLaunchAfter.AutoSize = true;
            _chkLaunchAfter.Location = new Point(25, 150);
            _chkLaunchAfter.ForeColor = Color.FromArgb(16, 185, 129);

            _progressBar = new ProgressBar();
            _progressBar.Location = new Point(25, 190);
            _progressBar.Size = new Size(505, 16);
            _progressBar.Visible = false;

            _lblStatus = new Label();
            _lblStatus.Text = "Click Install to begin setup.";
            _lblStatus.Location = new Point(25, 215);
            _lblStatus.Size = new Size(505, 22);
            _lblStatus.ForeColor = Color.FromArgb(148, 163, 184);

            _btnInstall = new Button();
            _btnInstall.Text = "Install";
            _btnInstall.Location = new Point(330, 250);
            _btnInstall.Size = new Size(110, 36);
            _btnInstall.FlatStyle = FlatStyle.Flat;
            _btnInstall.BackColor = Color.FromArgb(16, 185, 129);
            _btnInstall.ForeColor = Color.White;
            _btnInstall.Font = new Font("Segoe UI", 9.5F, FontStyle.Bold);
            _btnInstall.FlatAppearance.BorderSize = 0;
            _btnInstall.Cursor = Cursors.Hand;
            _btnInstall.Click += new EventHandler(BtnInstall_Click);

            _btnCancel = new Button();
            _btnCancel.Text = "Cancel";
            _btnCancel.Location = new Point(450, 250);
            _btnCancel.Size = new Size(80, 36);
            _btnCancel.FlatStyle = FlatStyle.Flat;
            _btnCancel.BackColor = Color.FromArgb(51, 65, 85);
            _btnCancel.ForeColor = Color.White;
            _btnCancel.FlatAppearance.BorderSize = 0;
            _btnCancel.Click += new EventHandler(delegate(object s, EventArgs e) { this.Close(); });

            _bodyPanel.Controls.Add(_lblDest);
            _bodyPanel.Controls.Add(_txtDestPath);
            _bodyPanel.Controls.Add(_btnBrowse);
            _bodyPanel.Controls.Add(_chkDesktopShortcut);
            _bodyPanel.Controls.Add(_chkStartMenuShortcut);
            _bodyPanel.Controls.Add(_chkLaunchAfter);
            _bodyPanel.Controls.Add(_progressBar);
            _bodyPanel.Controls.Add(_lblStatus);
            _bodyPanel.Controls.Add(_btnInstall);
            _bodyPanel.Controls.Add(_btnCancel);

            this.Controls.Add(_bodyPanel);
            this.Controls.Add(_headerPanel);
        }

        private void BtnBrowse_Click(object sender, EventArgs e)
        {
            FolderBrowserDialog fbd = new FolderBrowserDialog();
            fbd.Description = "Select Destination Folder for " + AppName;
            fbd.SelectedPath = _txtDestPath.Text;
            if (fbd.ShowDialog(this) == DialogResult.OK)
            {
                _txtDestPath.Text = fbd.SelectedPath;
            }
        }

        private void BtnInstall_Click(object sender, EventArgs e)
        {
            if (_isInstalling) return;

            string targetDir = _txtDestPath.Text.Trim();
            if (string.IsNullOrEmpty(targetDir))
            {
                MessageBox.Show("Please select a valid installation directory.", "Invalid Path", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            _isInstalling = true;
            _btnInstall.Enabled = false;
            _btnBrowse.Enabled = false;
            _txtDestPath.Enabled = false;
            _btnCancel.Enabled = false;
            _progressBar.Visible = true;
            _progressBar.Style = ProgressBarStyle.Marquee;

            _lblStatus.Text = "Installing " + AppName + " to " + targetDir + "...";
            _lblStatus.ForeColor = Color.FromArgb(56, 189, 248);

            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                try
                {
                    PerformInstallation(targetDir);

                    this.BeginInvoke(new Action(delegate()
                    {
                        _progressBar.Style = ProgressBarStyle.Continuous;
                        _progressBar.Value = 100;
                        _lblStatus.Text = "Installation completed successfully!";
                        _lblStatus.ForeColor = Color.FromArgb(52, 211, 153);
                        _btnCancel.Text = "Finish";
                        _btnCancel.Enabled = true;

                        if (_chkLaunchAfter.Checked)
                        {
                            string targetExe = Path.Combine(targetDir, ExeName);
                            if (File.Exists(targetExe))
                            {
                                ProcessStartInfo psi = new ProcessStartInfo(targetExe);
                                psi.WorkingDirectory = targetDir;
                                Process.Start(psi);
                            }
                        }

                        this.Close();
                    }));
                }
                catch (Exception ex)
                {
                    this.BeginInvoke(new Action(delegate()
                    {
                        _progressBar.Visible = false;
                        _lblStatus.Text = "Installation failed: " + ex.Message;
                        _lblStatus.ForeColor = Color.Red;
                        _btnInstall.Enabled = true;
                        _btnCancel.Enabled = true;
                        _isInstalling = false;
                        MessageBox.Show("Installation failed:\n\n" + ex.Message, "Setup Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }));
                }
            });
        }

        private void PerformInstallation(string targetDir)
        {
            // Terminate existing worker + bundled node engine processes so files are not locked
            try
            {
                ProcessStartInfo psiKill = new ProcessStartInfo();
                psiKill.FileName = "taskkill";
                psiKill.Arguments = "/F /T /IM " + ExeName; // /T: the engine runs as a child of the shell and would keep files locked
                psiKill.CreateNoWindow = true;
                psiKill.UseShellExecute = false;
                using (Process p = Process.Start(psiKill))
                {
                    p.WaitForExit(2000);
                }
            }
            catch { }
            try
            {
                ProcessStartInfo psiNodeKill = new ProcessStartInfo();
                psiNodeKill.FileName = "powershell.exe";
                psiNodeKill.Arguments = "-NoProfile -NonInteractive -Command \"$t=$env:FDW_TARGET_DIR; if($t){ Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -and $_.CommandLine.IndexOf($t,[System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }\"";
                psiNodeKill.EnvironmentVariables["FDW_TARGET_DIR"] = targetDir;
                psiNodeKill.CreateNoWindow = true;
                psiNodeKill.UseShellExecute = false;
                using (Process p2 = Process.Start(psiNodeKill))
                {
                    p2.WaitForExit(3000);
                }
            }
            catch { }
            Thread.Sleep(400);

            if (!Directory.Exists(targetDir))
            {
                Directory.CreateDirectory(targetDir);
            }

            Assembly asm = Assembly.GetExecutingAssembly();
            Stream zipStream = null;

            // 1. Look for embedded resource "PackagePayload"
            string[] resNames = asm.GetManifestResourceNames();
            foreach (string name in resNames)
            {
                if (name.IndexOf("PackagePayload", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase))
                {
                    zipStream = asm.GetManifestResourceStream(name);
                    break;
                }
            }

            // 2. If not embedded, look for package zip alongside setup exe
            if (zipStream == null)
            {
                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                string[] candidates = new string[] {
                    Path.Combine(baseDir, "package.zip"),
                    Path.Combine(baseDir, "Flipkart-Scraper-Worker-Windows-v1.0.0.zip"),
                    Path.Combine(baseDir, "Flipkart-Offer-Scraper-Windows.zip")
                };
                foreach (string c in candidates)
                {
                    if (File.Exists(c))
                    {
                        zipStream = File.OpenRead(c);
                        break;
                    }
                }
            }

            if (zipStream != null)
            {
                using (ZipArchive archive = new ZipArchive(zipStream, ZipArchiveMode.Read))
                {
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        string destinationPath = Path.GetFullPath(Path.Combine(targetDir, entry.FullName));
                        if (!destinationPath.StartsWith(Path.GetFullPath(targetDir), StringComparison.OrdinalIgnoreCase))
                        {
                            continue; // Prevent ZipSlip
                        }

                        if (entry.FullName.EndsWith("/") || entry.FullName.EndsWith("\\"))
                        {
                            Directory.CreateDirectory(destinationPath);
                        }
                        else
                        {
                            string dir = Path.GetDirectoryName(destinationPath);
                            if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
                            if (ShouldPreserveExistingFile(targetDir, destinationPath)) continue;
                            entry.ExtractToFile(destinationPath, true);
                        }
                    }
                }
                zipStream.Dispose();
            }
            else
            {
                // Fallback: Copy from local directory if running alongside tool
                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                string toolDir = Path.Combine(baseDir, "Flipkart-Scraper-Worker-Tool");
                if (!Directory.Exists(toolDir)) toolDir = baseDir;

                CopyDirectory(toolDir, targetDir, targetDir);
            }

            // Ensure all runtime working/download/session/staging directories exist in the install folder
            // and clean up any leftover temporary files in data\downloads from prior runs.
            EnsureWorkingDirectories(targetDir);
            CleanupStaleDownloads(Path.Combine(targetDir, "data", "downloads"));

            // Create Uninstall.bat
            string targetExe = Path.Combine(targetDir, ExeName);
            string uninstallBat = Path.Combine(targetDir, "Uninstall.bat");
            string uninstallContent = "@echo off\r\necho Uninstalling " + AppName + "...\r\ntaskkill /F /IM " + ExeName + " >nul 2>&1\r\ntimeout /t 2 /nobreak >nul\r\ncd ..\r\nrd /s /q \"" + targetDir + "\"\r\necho " + AppName + " uninstalled successfully.\r\npause\r\n";
            File.WriteAllText(uninstallBat, uninstallContent, Encoding.ASCII);

            // Create Desktop Shortcut
            if (_chkDesktopShortcut.Checked)
            {
                string desktopPath = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                string shortcutPath = Path.Combine(desktopPath, AppName + ".lnk");
                CreateShortcut(shortcutPath, targetExe, targetDir, "Flipkart Scraper Enterprise Worker Node");
            }

            // Create Start Menu Shortcut
            if (_chkStartMenuShortcut.Checked)
            {
                string programsPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), AppName);
                if (!Directory.Exists(programsPath)) Directory.CreateDirectory(programsPath);
                string shortcutPath = Path.Combine(programsPath, AppName + ".lnk");
                CreateShortcut(shortcutPath, targetExe, targetDir, "Flipkart Scraper Enterprise Worker Node");
            }
        }

        private static bool ShouldPreserveExistingFile(string rootDir, string destinationPath)
        {
            try
            {
                if (!File.Exists(destinationPath)) return false;
                string fullRoot = Path.GetFullPath(rootDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                string fullDest = Path.GetFullPath(destinationPath);
                if (!fullDest.StartsWith(fullRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) return false;
                string rel = fullDest.Substring(fullRoot.Length + 1);
                if (string.Equals(rel, "worker-config.json", StringComparison.OrdinalIgnoreCase))
                {
                    FileInfo fi = new FileInfo(fullDest);
                    return fi.Length > 0;
                }
                if (rel.StartsWith("data" + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) &&
                    !rel.StartsWith("data" + Path.DirectorySeparatorChar + "downloads" + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            catch { }
            return false;
        }

        private static void EnsureWorkingDirectories(string targetDir)
        {
            string[] dirs = new string[] {
                Path.Combine(targetDir, "data"),
                Path.Combine(targetDir, "data", "downloads"),
                Path.Combine(targetDir, "data", "sessions"),
                Path.Combine(targetDir, "data", "staging"),
                Path.Combine(targetDir, "data", "staging", "offers"),
                Path.Combine(targetDir, "data", "staging", "prices"),
                Path.Combine(targetDir, "data", "chrome-seller-profile"),
                Path.Combine(targetDir, "data", "chrome-recall-profile"),
                Path.Combine(targetDir, "data", "chrome-active-listings-profile")
            };
            foreach (string d in dirs)
            {
                try
                {
                    if (!Directory.Exists(d)) Directory.CreateDirectory(d);
                }
                catch { }
            }
        }

        private static void CleanupStaleDownloads(string downloadsDir)
        {
            try
            {
                if (!Directory.Exists(downloadsDir)) return;
                foreach (string file in Directory.GetFiles(downloadsDir))
                {
                    try { File.Delete(file); } catch { }
                }
            }
            catch { }
        }

        private static void CopyDirectory(string sourceDir, string targetDir, string rootTargetDir)
        {
            Directory.CreateDirectory(targetDir);
            foreach (string file in Directory.GetFiles(sourceDir))
            {
                string fileName = Path.GetFileName(file);
                if (fileName.EndsWith("-Setup.exe", StringComparison.OrdinalIgnoreCase)) continue;
                string dest = Path.Combine(targetDir, fileName);
                if (ShouldPreserveExistingFile(rootTargetDir, dest)) continue;
                File.Copy(file, dest, true);
            }
            foreach (string dir in Directory.GetDirectories(sourceDir))
            {
                string dirName = Path.GetFileName(dir);
                string destDir = Path.Combine(targetDir, dirName);
                CopyDirectory(dir, destDir, rootTargetDir);
            }
        }

        private static void CreateShortcut(string shortcutPath, string targetPath, string workingDir, string description)
        {
            try
            {
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) return;
                dynamic shell = Activator.CreateInstance(shellType);
                dynamic shortcut = shell.CreateShortcut(shortcutPath);
                shortcut.TargetPath = targetPath;
                shortcut.WorkingDirectory = workingDir;
                shortcut.Description = description;
                shortcut.Save();
            }
            catch { }
        }
    }
}
