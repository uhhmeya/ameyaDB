# ameyaDB
Stores Key-Val pairs over 5 EC2s each in a different AZ. Nodes use RAFT Consensus, incremental snapshotting, & WAL log.
Nodes forward messages to browser over a relay server on the bastion to display behavior & performance of cluster
during various raft edge cases

# High Level Overview
1. Built & Tested WAL + incremental snapshot crash recovery mechanism to restore DB state after arbitrary crashes.
2. Programmed coordinator-less TCP connection where nodes find peers in any boot order after arbitrary crashes.
3. Invented amGPT, a tool for sending messages from nodes to a React frontend over a relay server to debug crash behavior across cluster.
5. Provisioned 5 node AWS cluster with Terraform with persistent EBS volumes, VPC networking, & per node DNS via Route 53.
6. Added tool that lets browser terminate node, control who the node connects to, & control when node comes back up.
7. Built a seeded chaos test that layers crashes, send/receive only nodes, packet loss, slow disks, and freezes on AWS cluster to confirm correctness
8. Tediously built logging tool through scout nodes to further verify correctness via sweep test covering 34 classic handpicked raft edge cases


# Debug Analysis
1. Found race where kernel could reuse a file-descriptor(FD) that my process still thought was in use, fixed by changing which method closes the FD
2. Found race where follower could ACK a dead leader which hits a closed socket which crashes the follower. Fixed by ignoring SIGPIPE.
3. Handled the mid-flush crash data loss edge case by pouring writes into a temp file then atomically renaming it
4. Found race where crash recovery could re-order writes. Fixed it by flushing to WAL and assigning log index under one lock.
5. Found that if you grab dirty keys when building the snap and a crash occurs, then there's a race window where a write can be applied without the key being marked dirty. (data loss)
6. Found that terminating a process is not enough to simulate crash since the kernel cleanly closes sockets & FINs every peer. Fixed by jumping an IPTABLES chain off both INPUT & OUTPUT hooks to drop mesh traffic before the kill, destroying FIN/RST packets & Requiring the nodes to infer death from timeout – correctly simulating real crash behavior
7. Found race where delay between when a tcp wire breaks and when a node notices can cause a bug where a quick reconnect during healthy network conditions can cause a false report regarding the death of a node
8. I defined downtime in my code as sum of all intervals >= 100ms where NO client was ACK'd. I found that this is a bug since it counted time when leader election was impossible as downtime. This causes the severity of the random fault schedule to influence the AV metrics. This creates a confounding variable. I fixed this by having my test harness use the fault schedule to compute the intervals of an unrecoverable cluster.

# Tricky Raft Debugging
I thought that a minority partition leader who steps down after a cluster heals could safely tell the clients that their pending writes failed, 
I thought that even if the minority partition leader had caused its suffix to be stored in the disk of the minority partition followers, that the majority partition leader would have those entries overriden.  
I learned that this is not necessarily true since the majority party leader can crash after the cluster heals, but before it can send its NO-OP
In this case, a minority partition follower can become the leader and actually have the "pending writes" from the stale leader reach quorum. 

# `./dooby.sh --fresh`
Run this every time terraform/packer/dooby is edited.

# usage
1. download project & cd to it
2. ameyaDB % chmod +x dooby.sh && ./dooby.sh
3. that's it :)

# Why is my IDE not recognizing the CPP files?
1. run `cmake -S . -B yap/build` from `engine/`
2. click the `file` on the top left of your screen
3. click invalidate caches
4. click invalidate & restart

# How to run script
chmod +x dooby.sh && ./dooby.sh

# ./dooby.sh --fresh
run this everytime terraform/dooby/packer is updated











