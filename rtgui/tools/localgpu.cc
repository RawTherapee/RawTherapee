
#include "localgpu.h"
#include "../options.h"
#include "../multilangmgr.h"
#include <glibmm/fileutils.h>
#include <glibmm/miscutils.h>
#include <ctime>
#include <fstream>
#include <sstream>

namespace {
Glib::ustring jsonEscape(const Glib::ustring& s) {
    Glib::ustring o;
    for (auto c : s) {
        if (c == '"' || c == '\\') { o += '\\'; o += c; }
        else if (c == '\n') o += "\\n";
        else o += c;
    }
    return o;
}
bool readFile(const Glib::ustring& path, std::string& out) {
    try { out = Glib::file_get_contents(path); return true; }
    catch (...) { return false; }
}
bool contains(const std::string& s, const char* needle) { return s.find(needle) != std::string::npos; }
}

LocalGpu::LocalGpu()
    : Gtk::Expander(M("TP_LOCALGPU_LABEL")), sendBtn(M("TP_LOCALGPU_SEND")),
      openBtn(M("TP_LOCALGPU_OPEN")), retryBtn(M("TP_LOCALGPU_RETRY"))
{
    auto& opt = App::get().options();
    if (opt.localGpuInbox.empty())
        opt.localGpuInbox = Glib::build_filename(Glib::get_home_dir(), "rawtherapee-fork", "muse-space", "desktop-gpu", "inbox");
    if (opt.localGpuOutbox.empty())
        opt.localGpuOutbox = Glib::build_filename(Glib::get_home_dir(), "rawtherapee-fork", "muse-space", "desktop-gpu", "outbox");
    auto* box = Gtk::manage(new Gtk::Box(Gtk::ORIENTATION_VERTICAL, 4));
    for (auto s : {"flux-kontext-q6","juggernaut-inpaint","juggernaut-florence-inpaint","kontext-subject-scene","juggernaut-txt2img"})
        scenario.append(s);
    scenario.set_active(0);
    prompt.set_placeholder_text(M("TP_LOCALGPU_PROMPT"));
    seed.set_range(0, 999999); seed.set_value(42); seed.set_increments(1, 10);
    steps.set_range(1, 60); steps.set_value(20); steps.set_increments(1, 5);
    strength.set_range(0.0, 1.0); strength.set_value(0.85); strength.set_digits(2);
    inboxEntry.set_text(opt.localGpuInbox);
    outboxEntry.set_text(opt.localGpuOutbox);
    auto row = [&](const char* label, Gtk::Widget& w) {
        auto* h = Gtk::manage(new Gtk::Box(Gtk::ORIENTATION_HORIZONTAL, 4));
        h->pack_start(*Gtk::manage(new Gtk::Label(label)), Gtk::PACK_SHRINK);
        h->pack_start(w, Gtk::PACK_EXPAND_WIDGET);
        box->pack_start(*h, Gtk::PACK_SHRINK);
    };
    row("Scenario", scenario); row("Prompt", prompt);
    maskPrompt.set_placeholder_text("Mask: describe object (Florence2)");
    maskFile.set_placeholder_text("Mask file PNG (drawn mask)");
    row("Mask text", maskPrompt); row("Mask file", maskFile);
    photo2File.set_placeholder_text("Second image path (optional)");
    row("Image 2", photo2File);
    row("Seed", seed); row("Steps", steps); row("Strength", strength);
    row("Inbox", inboxEntry); row("Outbox", outboxEntry);
    auto* btns = Gtk::manage(new Gtk::Box(Gtk::ORIENTATION_HORIZONTAL, 4));
    btns->pack_start(sendBtn, Gtk::PACK_EXPAND_WIDGET);
    btns->pack_start(retryBtn, Gtk::PACK_SHRINK);
    btns->pack_start(openBtn, Gtk::PACK_SHRINK);
    box->pack_start(*btns, Gtk::PACK_SHRINK);
    status.set_line_wrap(true); status.set_xalign(0);
    box->pack_start(status, Gtk::PACK_SHRINK);
    add(*box);
    openBtn.set_sensitive(false); retryBtn.set_sensitive(false);
    sendBtn.signal_clicked().connect(sigc::mem_fun(*this, &LocalGpu::onSend));
    retryBtn.signal_clicked().connect(sigc::mem_fun(*this, &LocalGpu::onRetry));
    openBtn.signal_clicked().connect([this]() {
        if (!resultPath.empty())
            Gio::AppInfo::launch_default_for_uri(Glib::filename_to_uri(resultPath));
    });
    Glib::ustring why;
    setStatus(watcherOnline(why) ? Glib::ustring(M("TP_LOCALGPU_READY")) : why);
    show_all_children();
}
LocalGpu::~LocalGpu() { pollConn.disconnect(); }
void LocalGpu::setStatus(const Glib::ustring& s) { status.set_text(s); }
bool LocalGpu::watcherOnline(Glib::ustring& why) {
    std::string hb;
    auto path = Glib::build_filename(outboxEntry.get_text(), "heartbeat.json");
    if (!readFile(path, hb)) { why = M("TP_LOCALGPU_OFFLINE"); return false; }
    if (contains(hb, "\"comfy_ok\": false") || contains(hb, "\"comfy_ok\":false")) {
        why = M("TP_LOCALGPU_COMFY_DOWN"); return false;
    }
    return true;
}
void LocalGpu::onRetry() { seed.set_value(seed.get_value() + 1); onSend(); }
void LocalGpu::onSend() {
    auto& opt = App::get().options();
    opt.localGpuInbox = inboxEntry.get_text();
    opt.localGpuOutbox = outboxEntry.get_text();
    Glib::ustring why;
    if (!watcherOnline(why)) { setStatus(why); return; }
    if (!renderDerivative) { setStatus(M("TP_LOCALGPU_NOIMAGE")); return; }
    if (prompt.get_text().empty() && scenario.get_active_text() != "lama-removal") {
        setStatus(M("TP_LOCALGPU_NOPROMPT")); return;
    }
    std::time_t t = std::time(nullptr);
    char buf[64]; std::strftime(buf, sizeof(buf), "job-%Y%m%d-%H%M%S", std::localtime(&t));
    jobId = buf;
    Glib::ustring input = jobId + ".jpg";
    Glib::ustring output = jobId + "_result.png";
    Glib::ustring inPath = Glib::build_filename(opt.localGpuInbox, input);
    setStatus(M("TP_LOCALGPU_RENDERING"));
    if (!renderDerivative(inPath)) { setStatus(M("TP_LOCALGPU_RENDERFAIL")); return; }
    std::ostringstream js;
    js << "{\"id\":\"" << jobId << "\",\"scenario\":\"" << scenario.get_active_text()
       << "\",\"input\":\"" << input << "\",\"prompt\":\"" << jsonEscape(prompt.get_text())
       << "\",\"seed\":" << int(seed.get_value()) << ",\"steps\":" << int(steps.get_value())
       << ",\"input2\":\"" << jsonEscape(photo2File.get_text()) << "\",\"mask_prompt\":\"" << jsonEscape(maskPrompt.get_text()) << "\",\"mask\":\"" << jsonEscape(maskFile.get_text()) << "\",\"strength\":" << strength.get_value() << ",\"output\":\"" << output << "\"}";
    Glib::ustring tmp = Glib::build_filename(opt.localGpuInbox, jobId + ".json.tmp");
    Glib::ustring dst = Glib::build_filename(opt.localGpuInbox, jobId + ".json");
    try {
        Glib::file_set_contents(tmp, js.str());
        Gio::File::create_for_path(tmp)->move(Gio::File::create_for_path(dst));
    } catch (...) { setStatus(M("TP_LOCALGPU_WRITEFAIL")); return; }
    resultPath = Glib::build_filename(opt.localGpuOutbox, output);
    startTime = (long long)t;
    sendBtn.set_sensitive(false); openBtn.set_sensitive(false); retryBtn.set_sensitive(false);
    setStatus(Glib::ustring::compose(M("TP_LOCALGPU_QUEUED"), jobId));
    pollConn.disconnect();
    pollConn = Glib::signal_timeout().connect_seconds(sigc::mem_fun(*this, &LocalGpu::poll), 2);
}
bool LocalGpu::poll() {
    auto& opt = App::get().options();
    std::string st;
    auto path = Glib::build_filename(opt.localGpuOutbox, jobId + ".status.json");
    long long elapsed = (long long)std::time(nullptr) - startTime;
    if (readFile(path, st)) {
        sendBtn.set_sensitive(true);
        if (contains(st, "\"ok\": true") || contains(st, "\"ok\":true")) {
            setStatus(Glib::ustring::compose(M("TP_LOCALGPU_DONE"), (int)elapsed));
            openBtn.set_sensitive(true); retryBtn.set_sensitive(true);
        } else {
            setStatus(Glib::ustring::compose(M("TP_LOCALGPU_FAILED"), Glib::ustring(st.substr(0, 300))));
            retryBtn.set_sensitive(true);
        }
        return false;
    }
    std::string hb;
    bool running = readFile(Glib::build_filename(opt.localGpuOutbox, "heartbeat.json"), hb)
                   && contains(hb, jobId.c_str());
    setStatus(Glib::ustring::compose(running ? M("TP_LOCALGPU_RUNNING") : M("TP_LOCALGPU_WAITING"), (int)elapsed));
    return true;
}
