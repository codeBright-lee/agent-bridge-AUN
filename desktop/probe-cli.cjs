// 小样验证参数列表、中文输出和退出码，不连接后台或改动身份。
process.stdout.write(JSON.stringify({ message: "CLI 子进程调用正常", arguments: process.argv.slice(2) }));
