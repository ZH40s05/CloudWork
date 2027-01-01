// Native GTK host for the same JSON BasicMessageChannel as the Windows runner.
#include <flutter_linux/flutter_linux.h>
#include <gtk/gtk.h>
#include <string.h>
#include <unistd.h>

static GtkWindow *window;
static GtkStatusIcon *tray;
static GtkWidget *menu, *toggle_item;
static FlBasicMessageChannel *channel;
static FlJsonMessageCodec *codec;
static GSubprocess *worker;
static GDataInputStream *events;
static GOutputStream *commands;
static gboolean ready, closing, paused, login;

static const char *field(FlValue *message, const char *key) {
  FlValue *v = fl_value_lookup_string(message, key);
  return v && fl_value_get_type(v) == FL_VALUE_TYPE_STRING ? fl_value_get_string(v) : "";
}

static void post(const char *json) {
  if (!ready) return;
  g_autoptr(FlValue) m = fl_json_message_codec_decode(codec, json, NULL);
  if (m) fl_basic_message_channel_send(channel, m, NULL, NULL, NULL);
}

static void write_command(const char *json) {
  if (!worker || closing) return;
  g_autofree gchar *line = g_strconcat(json, "\n", NULL);
  if (!g_output_stream_write_all(commands, line, strlen(line), NULL, NULL, NULL))
    g_subprocess_force_exit(worker);
}

static void show_panel(void) {
  gtk_widget_show_all(GTK_WIDGET(window));
  gtk_window_present(window);
  post("{\"type\":\"visibility\",\"visible\":true}");
}

static gboolean hide_panel(void) {
  if (tray && gtk_status_icon_is_embedded(tray)) gtk_widget_hide(GTK_WIDGET(window));
  else gtk_window_iconify(window);  // No tray protocol on some GNOME desktops.
  post("{\"type\":\"hidden\"}");
  post("{\"type\":\"visibility\",\"visible\":false}");
  return TRUE;
}

static void quit_panel(void) {
  if (closing) return;
  write_command("{\"action\":\"quit\"}");
  closing = TRUE;
  g_output_stream_close(commands, NULL, NULL);
}

static void toggle_pause(void) {
  write_command(paused ? "{\"action\":\"resume\"}" : "{\"action\":\"pause\"}");
}

static void from_panel(FlBasicMessageChannel *ch, FlValue *m,
                       FlBasicMessageChannelResponseHandle *reply, gpointer data) {
  g_autoptr(FlValue) nil = fl_value_new_null();
  fl_basic_message_channel_respond(ch, reply, nil, NULL);
  if (fl_value_get_type(m) != FL_VALUE_TYPE_MAP) return;
  const char *op = field(m, "action");
  if (!strcmp(op, "hide")) { hide_panel(); return; }
  if (!strcmp(op, "quit")) { quit_panel(); return; }
  if (!strcmp(op, "minimize")) { gtk_window_iconify(window); return; }
  if (!strcmp(op, "maximize")) {
    if (gtk_window_is_maximized(window)) gtk_window_unmaximize(window);
    else gtk_window_maximize(window);
    return;
  }
  if (!strcmp(op, "drag")) {
    GdkSeat *seat = gdk_display_get_default_seat(gtk_widget_get_display(GTK_WIDGET(window)));
    int x, y; gdk_device_get_position(gdk_seat_get_pointer(seat), NULL, &x, &y);
    gtk_window_begin_move_drag(window, 1, x, y, GDK_CURRENT_TIME);
    return;
  }
  if (!strcmp(op, "ready")) ready = TRUE;
  g_autofree gchar *json = fl_json_message_codec_encode(codec, m, NULL);
  if (json) write_command(json);
}

static void read_next(GObject *source, GAsyncResult *result, gpointer arg) {
  gsize n;
  g_autofree gchar *line = g_data_input_stream_read_line_finish_utf8(events, result, &n, NULL);
  if (!line) {
    if (!closing) {
      GtkWidget *dialog = gtk_message_dialog_new(window, GTK_DIALOG_MODAL, GTK_MESSAGE_ERROR,
        GTK_BUTTONS_CLOSE, "CloudWork 连接进程已退出。请检查数据目录和运行库后重新启动。");
      gtk_dialog_run(GTK_DIALOG(dialog)); gtk_widget_destroy(dialog);
    }
    g_application_quit(g_application_get_default()); return;
  }
  g_autoptr(FlValue) m = fl_json_message_codec_decode(codec, line, NULL);
  if (ready && m && fl_value_get_type(m) == FL_VALUE_TYPE_MAP) {
    const char *type = field(m, "type");
    if (!strcmp(type, "accessPrompt") || !strcmp(type, "error") || !strcmp(type, "show")) show_panel();
    if (!strcmp(type, "status")) {
      const char *state = field(m, "state");
      paused = !strcmp(state, "paused");
      gboolean online = !strcmp(state, "online");
      gtk_widget_set_sensitive(toggle_item, online || paused);
      gtk_menu_item_set_label(GTK_MENU_ITEM(toggle_item), paused ? "恢复连接" : "暂停控制");
      FlValue *p = fl_value_lookup_string(m, "preview");
      FlValue *v = p && fl_value_get_type(p) == FL_VALUE_TYPE_MAP ? fl_value_lookup_string(p, "viewers") : NULL;
      gboolean sharing = v && fl_value_get_type(v) == FL_VALUE_TYPE_INT && fl_value_get_int(v) > 0;
      gtk_status_icon_set_tooltip_text(tray, sharing ? "CloudWork · 屏幕共享中" : paused ? "CloudWork · 已暂停" : online ? "CloudWork · 在线" : "CloudWork");
      gtk_window_set_title(window, sharing ? "CloudWork · 屏幕共享中" : "CloudWork");
      gtk_status_icon_set_from_icon_name(tray, sharing ? "video-display" : online ? "network-transmit-receive" : "network-workgroup");
    }
    if (strcmp(type, "show")) fl_basic_message_channel_send(channel, m, NULL, NULL, NULL);
  }
  g_data_input_stream_read_line_async(events, G_PRIORITY_DEFAULT, NULL, read_next, NULL);
}

static void popup(GtkStatusIcon *icon, guint button, guint time, gpointer data) {
  gtk_menu_popup(GTK_MENU(menu), NULL, NULL, gtk_status_icon_position_menu, icon, button, time);
}

static GtkWidget *item(const char *label, GCallback callback) {
  GtkWidget *w = gtk_menu_item_new_with_label(label);
  gtk_menu_shell_append(GTK_MENU_SHELL(menu), w);
  g_signal_connect_swapped(w, "activate", callback, NULL);
  return w;
}

static gboolean state_changed(GtkWidget *w, GdkEventWindowState *e, gpointer data) {
  if (!(e->new_window_state & GDK_WINDOW_STATE_ICONIFIED) && gtk_widget_get_visible(w))
    post("{\"type\":\"visibility\",\"visible\":true}");
  post(e->new_window_state & GDK_WINDOW_STATE_MAXIMIZED ? "{\"type\":\"window\",\"maximized\":true}" : "{\"type\":\"window\",\"maximized\":false}");
  return FALSE;
}

static void activate(GtkApplication *app, gpointer data) {
  if (window) { show_panel(); return; }
  g_autofree char *exe = g_file_read_link("/proc/self/exe", NULL);
  g_autofree char *dir = g_path_get_dirname(exe);
  g_autofree char *node = g_build_filename(dir, "node", NULL);
  g_autofree char *script = g_build_filename(dir, "clients", "portable", "panel.mjs", NULL);
  g_autoptr(GError) error = NULL;
  worker = g_subprocess_new(G_SUBPROCESS_FLAGS_STDIN_PIPE | G_SUBPROCESS_FLAGS_STDOUT_PIPE,
                            &error, node, script, login ? "--login" : NULL, NULL);
  if (!worker) { g_printerr("%s\n", error->message); return; }
  commands = g_subprocess_get_stdin_pipe(worker);
  events = g_data_input_stream_new(g_subprocess_get_stdout_pipe(worker));
  window = GTK_WINDOW(gtk_application_window_new(app));
  gtk_window_set_title(window, "CloudWork");
  gtk_window_set_default_size(window, 466, 610);
  gtk_window_set_position(window, GTK_WIN_POS_CENTER);
  gtk_window_set_icon_name(window, "network-workgroup");
  // The shared Flutter panel supplies the draggable title bar.
  gtk_window_set_decorated(window, FALSE);
  gtk_widget_set_size_request(GTK_WIDGET(window), 380, 390);
  g_signal_connect_swapped(window, "delete-event", G_CALLBACK(hide_panel), NULL);
  g_signal_connect(window, "window-state-event", G_CALLBACK(state_changed), NULL);
  tray = gtk_status_icon_new_from_icon_name("network-workgroup");
  gtk_status_icon_set_title(tray, "CloudWork");
  menu = gtk_menu_new();
  item("显示 CloudWork", G_CALLBACK(show_panel));
  toggle_item = item("暂停控制", G_CALLBACK(toggle_pause));
  item("退出", G_CALLBACK(quit_panel));
  gtk_widget_show_all(menu);
  g_signal_connect_swapped(tray, "activate", G_CALLBACK(show_panel), NULL);
  g_signal_connect(tray, "popup-menu", G_CALLBACK(popup), NULL);
  g_autoptr(FlDartProject) project = fl_dart_project_new();
  FlView *view = fl_view_new(project);
  gtk_container_add(GTK_CONTAINER(window), GTK_WIDGET(view));
  gtk_widget_realize(GTK_WIDGET(view));
  codec = fl_json_message_codec_new();
  channel = fl_basic_message_channel_new(fl_engine_get_binary_messenger(fl_view_get_engine(view)),
                                        "cloudwork/panel", FL_MESSAGE_CODEC(codec));
  fl_basic_message_channel_set_message_handler(channel, from_panel, NULL, NULL);
  g_data_input_stream_read_line_async(events, G_PRIORITY_DEFAULT, NULL, read_next, NULL);
  gtk_widget_show_all(GTK_WIDGET(window));
  gtk_widget_grab_focus(GTK_WIDGET(view));
  if (login) hide_panel();
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);
  login = argc == 2 && !strcmp(argv[1], "--login");
  g_set_application_name("CloudWork");
  g_autoptr(GtkApplication) app = gtk_application_new("io.cloudwork.Client", G_APPLICATION_DEFAULT_FLAGS);
  g_signal_connect(app, "activate", G_CALLBACK(activate), NULL);
  int rc = g_application_run(G_APPLICATION(app), 1, argv);
  if (worker) { quit_panel(); g_subprocess_wait(worker, NULL, NULL); }
  return rc;
}
