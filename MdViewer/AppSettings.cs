using System.Text.Json;
using System.Text.Json.Serialization;

namespace MdViewer;

/// <summary>
/// %APPDATA%\MdViewer\settings.json に保存するユーザ設定。
/// </summary>
public sealed class AppSettings
{
    public const int MaxRecent = 12;

    public string Theme { get; set; } = "light";
    public double Zoom { get; set; } = 1.0;
    public bool TocVisible { get; set; } = true;
    /// <summary>編集欄とプレビューのスクロールを連動させる</summary>
    public bool SyncScroll { get; set; } = true;
    /// <summary>目次の幅 (px)</summary>
    public int TocWidth { get; set; } = 260;
    /// <summary>目次を除いた幅のうち、編集欄が占める割合</summary>
    public double EditorRatio { get; set; } = 0.5;
    /// <summary>起動時に GitHub Releases の新版を確認する</summary>
    public bool UpdateCheck { get; set; } = true;
    /// <summary>「この版をスキップ」したタグ名 (例: v0.3.0)</summary>
    public string SkippedVersion { get; set; } = "";
    public List<string> Recent { get; set; } = new();
    public WindowState Window { get; set; } = new();

    public sealed class WindowState
    {
        public int X { get; set; } = -1;
        public int Y { get; set; } = -1;
        public int Width { get; set; } = 1200;
        public int Height { get; set; } = 820;
        public bool Maximized { get; set; }
    }

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.Never,
    };

    public static string Directory =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "MdViewer");

    public static string FilePath => Path.Combine(Directory, "settings.json");

    public static AppSettings Load() => TryLoad() ?? new AppSettings();

    private static AppSettings? TryLoad()
    {
        try
        {
            if (File.Exists(FilePath))
            {
                var s = JsonSerializer.Deserialize<AppSettings>(File.ReadAllText(FilePath), JsonOptions);
                if (s != null)
                {
                    s.Recent = s.Recent.Where(p => !string.IsNullOrWhiteSpace(p)).Distinct(StringComparer.OrdinalIgnoreCase).Take(MaxRecent).ToList();
                    if (s.Zoom < 0.5 || s.Zoom > 3) s.Zoom = 1.0;
                    if (s.TocWidth is < 120 or > 4000) s.TocWidth = 260;
                    if (!(s.EditorRatio is >= 0.1 and <= 0.9)) s.EditorRatio = 0.5;
                    if (s.Theme != "dark" && s.Theme != "light") s.Theme = "light";
                    return s;
                }
            }
        }
        catch
        {
            // 壊れた設定ファイルは無視して既定値で起動
        }
        return null;
    }

    /// <summary>
    /// 最新の設定を読み直してから変更だけを加えて保存する。
    /// ウィンドウはファイルごとに別プロセスなので、丸ごと書き戻すと他のウィンドウの履歴や設定を消してしまう。
    /// </summary>
    public void Update(Action<AppSettings> change)
    {
        Reload();
        change(this);
        try
        {
            System.IO.Directory.CreateDirectory(Directory);
            var tmp = FilePath + "." + Environment.ProcessId + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(this, JsonOptions));
            File.Move(tmp, FilePath, overwrite: true);
        }
        catch
        {
            // 設定保存失敗は致命的ではない
        }
    }

    public void Reload()
    {
        if (TryLoad() is not { } latest) return;
        Theme = latest.Theme;
        Zoom = latest.Zoom;
        TocVisible = latest.TocVisible;
        SyncScroll = latest.SyncScroll;
        TocWidth = latest.TocWidth;
        EditorRatio = latest.EditorRatio;
        UpdateCheck = latest.UpdateCheck;
        SkippedVersion = latest.SkippedVersion;
        Recent = latest.Recent;
        Window = latest.Window;
    }

    public void TouchRecent(string path)
    {
        Recent.RemoveAll(p => string.Equals(p, path, StringComparison.OrdinalIgnoreCase));
        Recent.Insert(0, path);
        if (Recent.Count > MaxRecent) Recent.RemoveRange(MaxRecent, Recent.Count - MaxRecent);
    }
}
