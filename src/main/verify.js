'use strict';
const { spawn } = require('node:child_process');
const { systemPreferences } = require('electron');

const TIMEOUT_MS = 120_000;

// Asks Windows to confirm that the person at the keyboard is the signed-in
// user: Windows Hello (PIN, fingerprint, face) when it is set up, otherwise the
// account password. Prints one word: verified, canceled or failed.
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;

public static class JoeVerify {
  [ComImport, Guid("39E050C3-4E74-441A-8DC0-B81104DF949C"), InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]
  interface IUserConsentVerifierInterop {
    [PreserveSig] int RequestVerificationForWindowAsync(IntPtr window, IntPtr message, ref Guid riid, out IntPtr operation);
  }
  [ComImport, Guid("00000036-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]
  interface IAsyncInfo {
    [PreserveSig] int get_Id(out uint id);
    [PreserveSig] int get_Status(out int status);
    [PreserveSig] int get_ErrorCode(out int code);
    [PreserveSig] int Cancel();
    [PreserveSig] int Close();
  }
  // IAsyncOperation<UserConsentVerificationResult>
  [ComImport, Guid("FD596FFD-2318-558F-9DBE-D21DF43764A5"), InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]
  interface IConsentOperation {
    [PreserveSig] int put_Completed(IntPtr handler);
    [PreserveSig] int get_Completed(out IntPtr handler);
    [PreserveSig] int GetResults(out int result);
  }

  [DllImport("combase.dll")] static extern int RoGetActivationFactory(IntPtr classId, ref Guid iid, out IntPtr factory);
  [DllImport("combase.dll")] static extern int WindowsCreateString([MarshalAs(UnmanagedType.LPWStr)] string source, int length, out IntPtr hstring);
  [DllImport("combase.dll")] static extern int WindowsDeleteString(IntPtr hstring);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDUI_INFO { public int cbSize; public IntPtr hwndParent; public string pszMessageText; public string pszCaptionText; public IntPtr hbmBanner; }
  [DllImport("credui.dll", CharSet = CharSet.Unicode)]
  static extern int CredUIPromptForWindowsCredentials(ref CREDUI_INFO info, int authError, ref uint authPackage, IntPtr inBuffer, uint inSize, out IntPtr outBuffer, out uint outSize, ref bool save, int flags);
  [DllImport("credui.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredUnPackAuthenticationBuffer(int flags, IntPtr buffer, uint size, StringBuilder user, ref int userLength, StringBuilder domain, ref int domainLength, StringBuilder password, ref int passwordLength);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool LogonUser(string user, string domain, string password, int type, int provider, out IntPtr token);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("ole32.dll")] static extern void CoTaskMemFree(IntPtr memory);

  // Windows Hello. Returns: 0 verified, 6 canceled, 1-3 not available, other failed.
  static int Hello(IntPtr window, string message, int timeoutMs) {
    const string className = "Windows.Security.Credentials.UI.UserConsentVerifier";
    IntPtr classId, text, factoryPtr, operationPtr;
    Marshal.ThrowExceptionForHR(WindowsCreateString(className, className.Length, out classId));
    Marshal.ThrowExceptionForHR(WindowsCreateString(message, message.Length, out text));
    try {
      Guid interopId = new Guid("39E050C3-4E74-441A-8DC0-B81104DF949C");
      Marshal.ThrowExceptionForHR(RoGetActivationFactory(classId, ref interopId, out factoryPtr));
      var factory = (IUserConsentVerifierInterop)Marshal.GetObjectForIUnknown(factoryPtr);
      Marshal.Release(factoryPtr);
      Guid operationId = new Guid("FD596FFD-2318-558F-9DBE-D21DF43764A5");
      Marshal.ThrowExceptionForHR(factory.RequestVerificationForWindowAsync(window, text, ref operationId, out operationPtr));
      object operation = Marshal.GetObjectForIUnknown(operationPtr);
      Marshal.Release(operationPtr);
      var info = (IAsyncInfo)operation;
      int status = 0;
      for (int waited = 0; ; waited += 100) {
        Marshal.ThrowExceptionForHR(info.get_Status(out status));
        if (status != 0) break;
        if (waited >= timeoutMs) { info.Cancel(); return 6; }
        Thread.Sleep(100);
      }
      if (status == 2) return 6;
      if (status != 1) return -1;
      int result;
      Marshal.ThrowExceptionForHR(((IConsentOperation)operation).GetResults(out result));
      return result;
    } finally {
      WindowsDeleteString(classId);
      WindowsDeleteString(text);
    }
  }

  // The classic Windows Security password prompt, for PCs without Windows Hello.
  static string Password(IntPtr window, string message) {
    var info = new CREDUI_INFO { hwndParent = window, pszMessageText = message, pszCaptionText = "Verify it is you" };
    info.cbSize = Marshal.SizeOf(info);
    int authError = 0;
    for (int attempt = 0; attempt < 3; attempt++) {
      uint package = 0; IntPtr buffer; uint size; bool save = false;
      int shown = CredUIPromptForWindowsCredentials(ref info, authError, ref package, IntPtr.Zero, 0, out buffer, out size, ref save, 0x200);
      if (shown != 0) return "canceled";
      var user = new StringBuilder(512); var domain = new StringBuilder(512); var password = new StringBuilder(512);
      int userLength = 512, domainLength = 512, passwordLength = 512;
      bool unpacked = CredUnPackAuthenticationBuffer(1, buffer, size, user, ref userLength, domain, ref domainLength, password, ref passwordLength);
      CoTaskMemFree(buffer);
      if (unpacked) {
        string name = user.ToString(); string realm = domain.ToString();
        int slash = name.IndexOf('\\');
        if (slash >= 0) { realm = name.Substring(0, slash); name = name.Substring(slash + 1); }
        IntPtr token;
        if (LogonUser(name, realm.Length > 0 ? realm : null, password.ToString(), 2, 0, out token)) {
          bool same;
          using (var identity = new WindowsIdentity(token)) same = identity.User.Equals(WindowsIdentity.GetCurrent().User);
          CloseHandle(token);
          if (same) return "verified";
        }
      }
      authError = 1326;
    }
    return "failed";
  }

  public static string Run(long window, string message, int timeoutMs) {
    int hello;
    try { hello = Hello(new IntPtr(window), message, timeoutMs); } catch { hello = 1; }
    if (hello == 0) return "verified";
    if (hello == 6) return "canceled";
    if (hello >= 1 && hello <= 3) return Password(new IntPtr(window), message);
    return "failed";
  }
}
'@
[Console]::Out.WriteLine([JoeVerify]::Run(__WINDOW__, '__MESSAGE__', __TIMEOUT__))
`;

function windowsVerify(windowHandle, message) {
  const script = SCRIPT.replace('__WINDOW__', String(BigInt(windowHandle)))
    .replace('__MESSAGE__', String(message).replace(/'/g, "''"))
    .replace('__TIMEOUT__', String(TIMEOUT_MS - 15_000));
  return new Promise((resolve) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-MTA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    let errors = '';
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (errors += chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, reason: 'failed', detail: error.message });
    });
    child.on('exit', () => {
      clearTimeout(timer);
      const word = output.trim().split(/\s+/).pop() || '';
      if (word === 'verified') resolve({ ok: true });
      else resolve({ ok: false, reason: word === 'canceled' ? 'canceled' : 'failed', detail: errors.trim().slice(0, 300) });
    });
  });
}

/**
 * Confirms the signed-in user is present before something sensitive is shown.
 * Fails closed: anything other than a positive answer from the OS is a refusal.
 * @param {import('electron').BrowserWindow} win  the window the prompt belongs to
 * @returns {Promise<{ ok: boolean, reason?: 'canceled' | 'failed' | 'unsupported', detail?: string }>}
 */
async function verifyUser(win, message) {
  if (process.platform === 'win32') {
    const handle = win.getNativeWindowHandle();
    return windowsVerify(handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0)), message);
  }
  if (process.platform === 'darwin' && systemPreferences.canPromptTouchID()) {
    try {
      await systemPreferences.promptTouchID(message);
      return { ok: true };
    } catch {
      return { ok: false, reason: 'canceled' };
    }
  }
  return { ok: false, reason: 'unsupported' };
}

module.exports = { verifyUser };
