// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

interface IFairSeatEventInfo {
    function registry() external view returns (address);
    function organizer() external view returns (address);
}

/// @title EventRegistry
/// @notice Platform-level settings shared by every event: the platform operator address and the
///         payment-oracle key that confirms PSP payments. In production the owner is the
///         3-of-5 governance multisig behind a 30-day timelock; in the MVP it is the platform wallet.
contract EventRegistry is Ownable {
    address public paymentOracle;
    address[] public events;
    mapping(address => bool) public isRegistered;

    event PaymentOracleChanged(address indexed oracle);
    event EventRegistered(address indexed eventContract, address indexed organizer);

    error NotFromThisRegistry();
    error NotOrganizer();
    error AlreadyRegistered();

    constructor(address platformAddress, address oracle) Ownable(platformAddress) {
        paymentOracle = oracle;
        emit PaymentOracleChanged(oracle);
    }

    function platform() external view returns (address) {
        return owner();
    }

    function setPaymentOracle(address oracle) external onlyOwner {
        paymentOracle = oracle;
        emit PaymentOracleChanged(oracle);
    }

    /// @notice An organizer lists an event it deployed. Rules are validated by the event's constructor.
    function register(address eventContract) external {
        if (isRegistered[eventContract]) revert AlreadyRegistered();
        if (IFairSeatEventInfo(eventContract).registry() != address(this)) revert NotFromThisRegistry();
        if (IFairSeatEventInfo(eventContract).organizer() != msg.sender) revert NotOrganizer();
        isRegistered[eventContract] = true;
        events.push(eventContract);
        emit EventRegistered(eventContract, msg.sender);
    }

    function eventCount() external view returns (uint256) {
        return events.length;
    }
}
