#pragma once
#include <functional>
#include <gtkmm.h>
// Local GPU panel: submits current derivative + job JSON to ComfyUI watcher inbox.
class LocalGpu final : public Gtk::Expander {
public:
    LocalGpu();
    ~LocalGpu() override;
    std::function<bool(const Glib::ustring&)> renderDerivative; // set by EditorPanel
private:
    Gtk::ComboBoxText scenario;
    Gtk::Entry prompt;
    Gtk::Entry maskPrompt, maskFile, photo2File;
    Gtk::SpinButton seed, steps;
    Gtk::Scale strength;
    Gtk::Entry inboxEntry, outboxEntry;
    Gtk::Button sendBtn, openBtn, retryBtn;
    Gtk::Label status;
    Glib::ustring jobId, resultPath;
    sigc::connection pollConn;
    long long startTime = 0;
    void onSend();
    void onRetry();
    bool poll();
    void setStatus(const Glib::ustring& s);
    bool watcherOnline(Glib::ustring& why);
};
