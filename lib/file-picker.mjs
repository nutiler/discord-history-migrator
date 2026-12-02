import { spawn } from 'node:child_process';

export async function chooseFile() {
  if (process.platform !== 'win32')
    throw new Error('Paste the absolute JSON file path into the field.');
  const script = `Add-Type -AssemblyName System.Windows.Forms; $taskDialog = New-Object System.Windows.Forms.OpenFileDialog; $taskDialog.Filter = 'DiscordChatExporter JSON (*.json)|*.json'; $taskDialog.Title = 'Choose your DiscordChatExporter export'; if ($taskDialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; [Console]::Write($taskDialog.FileName) }`;
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-STA',
        '-WindowStyle',
        'Hidden',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64'),
      ],
      { windowsHide: true },
    );
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });
    child.on('error', () =>
      reject(new Error('Could not open the file picker. Paste the JSON path instead.')),
    );
    child.on('exit', (code) =>
      code
        ? reject(new Error('File picker closed with an error. Paste the JSON path instead.'))
        : resolve(output.trim().replace(/^\uFEFF/, '')),
    );
  });
}
