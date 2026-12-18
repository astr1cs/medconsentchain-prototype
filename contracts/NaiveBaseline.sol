// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

/**
 * @title NaiveBaseline (v2)
 * @notice Comparison contract with the same storage layout and patient
 *         operations as MedConsent v2, but with permission checks
 *         scattered across retrieval functions, no gateway registry and
 *         no access log. getRecordEmergency() models the documented
 *         pattern of an emergency path that skips the consent check.
 */
contract NaiveBaseline {

    struct RecordMetadata {
        bytes32 contentHash;
        string  ipfsPointer;
        uint64  createdAt;
        uint64  updatedAt;
        uint32  keyVersion;
        bool    exists;
    }

    struct Permission {
        uint64 expiresAt;
        uint32 keyVersion;
        bool   revoked;
        bool   exists;
    }

    address public immutable patient;

    mapping(bytes32 => RecordMetadata)                 private records;
    mapping(bytes32 => mapping(address => Permission)) private permissions;
    mapping(bytes32 => mapping(address => bytes))      private wrappedKeys;

    event RecordAdded(bytes32 indexed recordId, bytes32 contentHash, uint256 timestamp);
    event PermissionGranted(bytes32 indexed recordId, address indexed provider, uint64 expiresAt, uint32 keyVersion, uint256 timestamp);
    event PermissionRevoked(bytes32 indexed recordId, address indexed provider, uint256 timestamp);
    // No AccessLogged event: this is the gap versus MedConsent.

    error NotPatient();
    error RecordExists();
    error UnknownRecord();
    error UnknownPermission();
    error EmptyKey();
    error AccessDenied();

    modifier onlyPatient() {
        if (msg.sender != patient) revert NotPatient();
        _;
    }

    constructor() {
        patient = msg.sender;
    }

    function addRecord(bytes32 recordId, bytes32 contentHash, string calldata ipfsPointer) external onlyPatient {
        if (records[recordId].exists) revert RecordExists();
        records[recordId] = RecordMetadata({
            contentHash: contentHash,
            ipfsPointer: ipfsPointer,
            createdAt:   uint64(block.timestamp),
            updatedAt:   uint64(block.timestamp),
            keyVersion:  1,
            exists:      true
        });
        emit RecordAdded(recordId, contentHash, block.timestamp);
    }

    function grantPermission(bytes32 recordId, address provider, uint64 durationSeconds, bytes calldata wrappedKey) external onlyPatient {
        RecordMetadata storage r = records[recordId];
        if (!r.exists) revert UnknownRecord();
        if (wrappedKey.length == 0) revert EmptyKey();
        uint64 expiresAt = uint64(block.timestamp) + durationSeconds;
        permissions[recordId][provider] = Permission(expiresAt, r.keyVersion, false, true);
        wrappedKeys[recordId][provider] = wrappedKey;
        emit PermissionGranted(recordId, provider, expiresAt, r.keyVersion, block.timestamp);
    }

    function revokePermission(bytes32 recordId, address provider) external onlyPatient {
        Permission storage p = permissions[recordId][provider];
        if (!p.exists) revert UnknownPermission();
        p.revoked   = true;
        p.expiresAt = 0;
        delete wrappedKeys[recordId][provider];
        emit PermissionRevoked(recordId, provider, block.timestamp);
    }

    /// Check embedded in the retrieval function itself.
    function getRecord(bytes32 recordId, address provider) external view returns (bytes32, string memory) {
        Permission storage p = permissions[recordId][provider];
        if (!(p.exists && !p.revoked && block.timestamp <= p.expiresAt)) revert AccessDenied();
        RecordMetadata storage r = records[recordId];
        return (r.contentHash, r.ipfsPointer);
    }

    /// Second retrieval path with the check forgotten: the risk of scattered enforcement.
    function getRecordEmergency(bytes32 recordId) external view returns (bytes32, string memory) {
        RecordMetadata storage r = records[recordId];
        return (r.contentHash, r.ipfsPointer);
    }
}
