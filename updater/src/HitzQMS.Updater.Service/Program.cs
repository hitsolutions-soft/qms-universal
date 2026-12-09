using HitzQMS.Updater.Core;
using HitzQMS.Updater.Core.Configuration;
using HitzQMS.Updater.Service;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

var builder = Host.CreateApplicationBuilder(args);

// Layer protected machine configuration from C:\ProgramData\HitzQMS\updater\updater-config.json (optional).
var configuredRoot = builder.Configuration["Updater:UpdaterRootDirectory"]
    ?? UpdaterOptions.DefaultUpdaterRootDirectory;
var protectedConfigFile = Path.Combine(configuredRoot, "updater-config.json");
builder.Configuration.AddJsonFile(protectedConfigFile, optional: true, reloadOnChange: true);

builder.Services.AddWindowsService(options =>
{
    options.ServiceName = UpdaterOptions.WindowsServiceName;
});

builder.Services.Configure<UpdaterOptions>(
    builder.Configuration.GetSection(UpdaterOptions.SectionName));

builder.Services.AddHitzQmsUpdaterCore();
builder.Services.AddHostedService<UpdaterBackgroundWorker>();

builder.Logging.AddSimpleConsole(options =>
{
    options.TimestampFormat = "yyyy-MM-dd HH:mm:ss ";
    options.SingleLine = true;
});

var host = builder.Build();
await host.RunAsync();
