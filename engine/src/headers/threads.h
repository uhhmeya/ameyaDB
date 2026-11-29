#pragma once
#include <string>

void print(const std::string &msg);
void send_to_relay(const std::string &type, const std::string &msg);
void note(const std::string &type, const std::string &msg);
void drain_notes_4ever();
unsigned long long get_notes_lost();
long long wall_us_now();
void log_write(const std::string &k, const std::string &v, int end, long long t_us, long long lock_us, long long disk_us,
               long long commit_us, long long reply_us, int sent_now, bool replied);
void drain_writes_4ever();
long long get_and_update_life_count(int node_id);
void connect_to_CB();