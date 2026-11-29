# HC renderer first paint

This sequence shows the initial render for a newly spawned active agent. If an agent is already active when the observer subscribes, the initial feed snapshot triggers the same renderer startup and replay path.

```mermaid
sequenceDiagram
    autonumber
    participant Pi as Pi runtime
    participant Service as AgentService
    participant Feed as Activity feed
    participant Observer as HC observer
    participant HC as HC core
    participant Renderer as Child terminal renderer
    participant Socket as Local IPC socket

    Pi->>Service: Spawn agent
    Service-->>Pi: Agent accepted

    Note over Pi,Feed: Periodic refresh finds the agent active
    Pi->>Feed: Refresh
    Feed->>Service: Get activity summaries
    Service-->>Feed: Active state and work start
    Feed->>Feed: Read conversation entries
    Feed->>Feed: Project visible activity lines
    Feed->>Observer: Active state with snapshot lines

    Observer->>HC: List owned renderer terminals
    HC-->>Observer: No existing renderer found
    Observer->>HC: Start named child terminal with renderer
    HC->>Renderer: Start renderer process
    Renderer->>Socket: Listen for local IPC

    loop Wait for renderer readiness
        Observer->>Socket: Ping
        Socket-->>Observer: Acknowledge ping
    end

    Observer->>Socket: Reset display
    Socket-->>Observer: Acknowledge reset
    Observer->>Socket: Append snapshot lines
    Socket->>Renderer: Write lines to stdout
    Renderer-->>Observer: Acknowledge append
    Note over Renderer: First paint appears in the child terminal
```
