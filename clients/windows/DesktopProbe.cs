using System;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Security.Cryptography;
using System.Windows.Forms;

// A GUI executable: do not allocate a console or depend on the default terminal.
internal static class DesktopProbe {
    [STAThread]
    static int Main(string[] args) {
        bool check = args.Length == 1 && args[0] == "--check";
        if (!check && (args.Length < 1 || args.Length > 2 ||
            !Regex.IsMatch(args[0], @"\A[0-9a-f]{16}\z") ||
            (args.Length == 2 && args[1] != "--nested"))) return 2;
        Application.EnableVisualStyles();
        using (var form = new Form { Width = 440, Height = 210 })
        using (var timeout = new Timer { Interval = 45000 }) {
            var field = new TextBox { AccessibleName = "CloudWorkProbe", Dock = DockStyle.Top };
            form.Controls.Add(field);
            timeout.Tick += delegate { Application.Exit(); };
            timeout.Start();
            if (check) {
                form.Text = "CloudWork - desktop check";
                form.Shown += delegate { Console.WriteLine("READY " + form.Handle.ToInt64()); };
                field.TextChanged += delegate {
                    if (Regex.IsMatch(field.Text, @"\ACW-[a-f0-9]{20}\z")) Console.WriteLine("VALUE " + field.Text);
                };
                Application.Run(form);
            } else {
                RunLab(form, field, timeout, "CW-Lab-" + args[0], args.Length == 2);
            }
        }
        return 0;
    }

    static void RunLab(Form form, TextBox field, Timer timeout, string title, bool nested) {
        form.Text = title;
        using (var guard = new Form { Text = title + " guard", Width = 230, Height = 120,
                StartPosition = FormStartPosition.Manual, Left = 140, Top = 140 })
        using (var confirm = new Timer { Interval = 150 }) {
            guard.Activated += delegate { guard.Text = title + " active"; };
            guard.Deactivate += delegate { guard.Text = title + " interrupted"; };
            form.Shown += delegate { guard.Show(); };
            form.Menu = new MainMenu();
            Menu parent = form.Menu;
            if (nested) parent = parent.MenuItems.Add("File");
            var save = parent.MenuItems.Add("Save");
            save.Click += delegate { confirm.Start(); };
            // Let the menu invocation return before entering the modal loop.
            confirm.Tick += delegate {
                confirm.Stop();
                using (var dialog = new Form { Text = title + " confirm" }) {
                    dialog.Controls.Add(new Button { Text = "Commit", DialogResult = DialogResult.OK });
                    if (dialog.ShowDialog(form) != DialogResult.OK) return;
                }
                save.Enabled = false;
                try { form.Text = title + " " + Save(field.Text); }
                catch (Exception ex) { form.Text = title + " error " + ex.GetType().Name; }
                timeout.Stop();
                timeout.Interval = 2500;
                timeout.Start();
            };
            Application.Run(form);
        }
    }

    static string Save(string value) {
        string draft = Path.GetTempFileName();
        string saved = draft + ".saved";
        try {
            File.WriteAllText(draft, value, new UTF8Encoding(false));
            File.Move(draft, saved);
            try {
                using (var sha = SHA256.Create())
                    return BitConverter.ToString(sha.ComputeHash(File.ReadAllBytes(saved))).Replace("-", "");
            } finally { File.Delete(saved); }
        } finally { File.Delete(draft); }
    }
}
