const { DISCORD_APPLICATION_ID: id, DISCORD_BOT_TOKEN: token } = process.env
if (!/^\d{1,20}$/.test(id ?? '') || !token) {
  console.error('DISCORD_APPLICATION_ID と DISCORD_BOT_TOKEN を設定してください。')
  process.exitCode = 1
} else {
  const command = {
    name: 'asasift', description: 'このサーバーの朝刊配信を管理します', type: 1,
    integration_types: [0], contexts: [0], default_member_permissions: '32',
    options: [
      { type: 1, name: '登録', description: '現在のテキストチャンネルを次号からの朝刊配信先にします' },
      { type: 1, name: '確認', description: 'このサーバーの配信先を確認します' },
      { type: 1, name: '解除', description: 'このサーバーの朝刊配信を停止します' },
    ],
  }
  try {
    const response = await fetch('https://discord.com/api/v10/applications/' + id + '/commands', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
    })
    await response.body?.cancel()
    if (!response.ok) throw new Error('Discord HTTP ' + response.status)
    const install = new URL('https://discord.com/oauth2/authorize')
    install.search = new URLSearchParams({ client_id: id, scope: 'bot applications.commands', permissions: '3072', integration_type: '0' })
    console.log('コマンドを登録しました。各サーバーの管理者にこの招待リンクを案内してください。\n' + install.href)
  } catch (error) {
    console.error(/^Discord HTTP \d{3}$/.test(error.message) ? 'コマンド登録に失敗しました。' + error.message : 'Discordへの接続を確認できませんでした。')
    process.exitCode = 1
  }
}
