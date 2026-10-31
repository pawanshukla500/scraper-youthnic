using System;
using System.Diagnostics;
using System.IO;
using System.Text;

namespace FlipkartScraperLauncher
{
    class Program
    {
        static int Main(string[] args)
        {
            Console.OutputEncoding = Encoding.UTF8;
            Console.Title = "Flipkart Offer Scraper - Desktop Tool";

            PrintBanner();

            string baseDir = AppDomain.CurrentDomain.BaseDirectory;

            // 1. Locate Node.js runtime (bundled portable runtime first, then system PATH)
            string nodeExe = Path.Combine(baseDir, "engine", "runtime", "node.exe");
            if (!File.Exists(nodeExe))
            {
                nodeExe = Path.Combine(baseDir, "runtime", "node.exe");
            }
            if (!File.Exists(nodeExe))
            {
                // Fallback to system node if running in development
                nodeExe = FindOnPath("node.exe");
            }

            if (string.IsNullOrEmpty(nodeExe) || !File.Exists(nodeExe))
            {
                Console.ForegroundColor = ConsoleColor.Red;
                Console.WriteLine("\n[ERROR] Bundled runtime (engine\\runtime\\node.exe) was not found!");
                Console.ResetColor();
                Console.WriteLine("Please ensure you extracted the entire zip package before running.");
                Console.WriteLine("\nPress any key to exit...");
                Console.ReadKey();
                return 1;
            }

            // 2. Locate Scraper Script
            string scriptPath = Path.Combine(baseDir, "engine", "src", "scraper", "local-offer-scraper.js");
            if (!File.Exists(scriptPath))
            {
                scriptPath = Path.Combine(baseDir, "engine", "src", "local-offer-scraper.js");
            }
            if (!File.Exists(scriptPath))
            {
                scriptPath = Path.Combine(baseDir, "src", "scraper", "local-offer-scraper.js");
            }
            if (!File.Exists(scriptPath))
            {
                scriptPath = Path.Combine(baseDir, "local-offer-scraper.js");
            }

            if (!File.Exists(scriptPath))
            {
                Console.ForegroundColor = ConsoleColor.Red;
                Console.WriteLine("\n[ERROR] Scraper script (engine\\src\\local-offer-scraper.js) was not found!");
                Console.ResetColor();
                Console.WriteLine("\nPress any key to exit...");
                Console.ReadKey();
                return 1;
            }

            // 3. Launch Process
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = nodeExe;
                string extraArgs = args.Length > 0 ? " " + string.Join(" ", args) : "";
                psi.Arguments = "\"" + scriptPath + "\"" + extraArgs;
                psi.WorkingDirectory = Path.GetDirectoryName(scriptPath);
                psi.UseShellExecute = false;

                // Pass existing environment
                Process proc = Process.Start(psi);
                proc.WaitForExit();
                return proc.ExitCode;
            }
            catch (Exception ex)
            {
                Console.ForegroundColor = ConsoleColor.Red;
                Console.WriteLine("\n[ERROR] Failed to start scraper engine: " + ex.Message);
                Console.ResetColor();
                Console.WriteLine("\nPress any key to exit...");
                Console.ReadKey();
                return 1;
            }
        }

        static void PrintBanner()
        {
            Console.ForegroundColor = ConsoleColor.Cyan;
            Console.WriteLine(@"
  ============================================================
           FLIPKART OFFER SCRAPER — DESKTOP EDITION           
  ============================================================
  Ready-to-run Windows tool with inbuilt Hostinger VPS sync.
  ------------------------------------------------------------");
            Console.ResetColor();
        }

        static string FindOnPath(string fileName)
        {
            string pathEnv = Environment.GetEnvironmentVariable("PATH");
            if (string.IsNullOrEmpty(pathEnv)) return null;

            string[] paths = pathEnv.Split(';');
            foreach (string p in paths)
            {
                try
                {
                    string full = Path.Combine(p.Trim(), fileName);
                    if (File.Exists(full)) return full;
                }
                catch { }
            }
            return null;
        }
    }
}
