using System.Text;

namespace MdViewer;

/// <summary>
/// テキストファイルの読み込みと文字コード判定。
/// BOM → UTF-8 (厳密) → Shift_JIS (CP932) の順に試す。
/// 日本の古い .txt / .md が Shift_JIS のまま残っているケースが多いため。
/// </summary>
internal static class TextFile
{
    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    /// <param name="Lossy">文字コードを確定できず、書き戻すと元のデータを壊すおそれがある</param>
    /// <param name="Stamp">読み込んだ時点の更新日時 (UTC)。外部での変更の検知に使う</param>
    public sealed record Loaded(string Text, string EncodingName, bool Lossy, DateTime Stamp);

    public static Loaded Read(string path)
    {
        var stamp = File.GetLastWriteTimeUtc(path);
        byte[] bytes;
        using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (var ms = new MemoryStream())
        {
            fs.CopyTo(ms);
            bytes = ms.ToArray();
        }
        if (LooksBinary(bytes)) throw new InvalidDataException("テキストファイルではないようです。");
        var (text, name) = Decode(bytes);
        var lossy = name == "Shift_JIS" && !Encoding.GetEncoding(932).GetBytes(text).AsSpan().SequenceEqual(bytes);
        return new Loaded(text, name, lossy, stamp);
    }

    /// <summary>画像や Office 文書など。テキストに NUL は現れない (UTF-16 は BOM で見分ける)。</summary>
    private static bool LooksBinary(byte[] b)
    {
        var utf16 = b.Length >= 2 && ((b[0] == 0xFF && b[1] == 0xFE) || (b[0] == 0xFE && b[1] == 0xFF));
        return !utf16 && b.AsSpan(0, Math.Min(b.Length, 8000)).Contains((byte)0);
    }

    /// <summary>
    /// text をその文字コードで表せるか。表せない場合は最初の文字を返す
    /// (Shift_JIS の文書に絵文字などを書き足すと、そのまま保存すれば "?" に化けるため)。
    /// </summary>
    public static string? FirstUnencodable(string text, string encodingName)
    {
        if (encodingName != "Shift_JIS") return null;
        var strict = Encoding.GetEncoding(932, EncoderFallback.ExceptionFallback, DecoderFallback.ExceptionFallback);
        try
        {
            strict.GetByteCount(text);
            return null;
        }
        catch (EncoderFallbackException ex)
        {
            return ex.CharUnknownHigh != '\0' ? new string(new[] { ex.CharUnknownHigh, ex.CharUnknownLow }) : ex.CharUnknown.ToString();
        }
    }

    /// <summary>
    /// 読み込み時に判定した文字コード名で書き戻す (新規は UTF-8 / BOM 無し)。
    /// 同じフォルダに一時ファイルを書いてから置き換える (書き込み途中の破損を避ける)。
    /// File.Replace なので、元ファイルのアクセス権や属性は引き継がれる。
    /// </summary>
    public static void Write(string path, string text, string encodingName)
    {
        var enc = EncodingFromName(encodingName);
        var bytes = enc.GetPreamble().Concat(enc.GetBytes(text)).ToArray();
        var dir = Path.GetDirectoryName(path) ?? ".";
        var tmp = Path.Combine(dir, "." + Path.GetFileName(path) + ".mdviewer-tmp");
        try
        {
            File.WriteAllBytes(tmp, bytes);
            if (File.Exists(path)) File.Replace(tmp, path, null, ignoreMetadataErrors: true);
            else File.Move(tmp, path);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or PlatformNotSupportedException)
        {
            // 一時ファイルを作れない共有フォルダなどでは直接書き込む
            try { File.Delete(tmp); } catch { /* ignore */ }
            File.WriteAllBytes(path, bytes);
        }
    }

    public static Encoding EncodingFromName(string name) => name switch
    {
        "UTF-8 BOM" => new UTF8Encoding(encoderShouldEmitUTF8Identifier: true),
        "UTF-16 LE" => new UnicodeEncoding(bigEndian: false, byteOrderMark: true),
        "UTF-16 BE" => new UnicodeEncoding(bigEndian: true, byteOrderMark: true),
        "Shift_JIS" => Encoding.GetEncoding(932),
        _ => new UTF8Encoding(encoderShouldEmitUTF8Identifier: false),
    };

    /// <summary>テキストの改行コードを判定 ("\r\n" か "\n")。</summary>
    public static string DetectNewline(string text) => text.Contains("\r\n") ? "\r\n" : "\n";

    public static (string Text, string EncodingName) Decode(byte[] bytes)
    {
        if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF)
            return (Encoding.UTF8.GetString(bytes, 3, bytes.Length - 3), "UTF-8 BOM");
        if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE)
            return (Encoding.Unicode.GetString(bytes, 2, bytes.Length - 2), "UTF-16 LE");
        if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF)
            return (Encoding.BigEndianUnicode.GetString(bytes, 2, bytes.Length - 2), "UTF-16 BE");

        try
        {
            return (StrictUtf8.GetString(bytes), "UTF-8");
        }
        catch (DecoderFallbackException)
        {
            // UTF-8 として不正 → 日本語 Windows の既定 (CP932) とみなす
        }

        try
        {
            var sjis = Encoding.GetEncoding(932);
            return (sjis.GetString(bytes), "Shift_JIS");
        }
        catch
        {
            return (Encoding.UTF8.GetString(bytes), "UTF-8 (置換あり)");
        }
    }
}
